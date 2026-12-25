/*
 * Generated from schemas/platform-v1.schema.json. Run pnpm contracts:generate.
 */

/**
 * Hyphenated 8-4-4-4-12 hexadecimal UUID, case-insensitive; no URN, braces or surrounding whitespace.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "Id".
 */
export type Id = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "Sha256".
 */
export type Sha256 = string;
/**
 * Bounded engine codes accepted in protected execution events.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ProtectedExecutionErrorCode".
 */
export type ProtectedExecutionErrorCode =
  | "ACTION_FAILED"
  | "AMBIGUOUS_EVENT"
  | "AMBIGUOUS_REQUEST"
  | "ASSERTION_FAILED"
  | "AUTHENTICATED_REQUEST_ABORT_FAILED"
  | "AUTHENTICATION_FAILED"
  | "AUTH_ADAPTER_HASH_MISMATCH"
  | "AUTH_ADAPTER_REQUIRED"
  | "AUTH_CLEANUP_FAILED"
  | "AUTH_PROVIDER_REQUIRED"
  | "BEFORE_ASSERTION_FAILED"
  | "BINDING_TYPE_MISMATCH"
  | "BLOCKED"
  | "BUSINESS_TIMEOUT"
  | "CANCELLED"
  | "CATALOG_REQUIRED"
  | "CATALOG_SCOPE_CYCLE"
  | "CHILD_STEP_FAILED"
  | "CLEANUP_FAILED"
  | "CLEANUP_RESPONSE_INVALID"
  | "COMPILED_CHILDREN_REQUIRED"
  | "CONTEXT_CLOSE_FAILED"
  | "COOKIE_ORIGIN_NOT_ALLOWED"
  | "CREDENTIAL_EVIDENCE_FORBIDDEN"
  | "CREDENTIAL_PROVIDER_REQUIRED"
  | "CREDENTIAL_SHAPE_INVALID"
  | "DATASET_BUSY"
  | "DATASET_CONNECTION_UNAVAILABLE"
  | "DATASET_PAGINATION_INCOMPLETE"
  | "DATASET_REQUEST_TIMEOUT"
  | "DATASET_RESPONSE_INVALID"
  | "DATASET_RESPONSE_LIMIT"
  | "DATASET_TRANSPORT_FAILED"
  | "DATASET_UPSTREAM_REJECTED"
  | "DATASET_NOT_ASSIGNED"
  | "STALE_FENCE"
  | "LEASE_EXPIRED"
  | "REQUESTER_REVOKED"
  | "DATASET_TRANSFER_LIMIT"
  | "DATASET_BINDINGS_MISMATCH"
  | "DATASET_EXPECTED_TYPE"
  | "DATASET_FIELD_MISSING"
  | "DATASET_KEY_TYPE"
  | "DATASET_PROVIDER_REQUIRED"
  | "DATASET_READ_ERROR"
  | "DATASET_RESOLVER_REQUIRED"
  | "DATASET_RESULT_LIMIT"
  | "DATASET_ROW_MISSING"
  | "DATASET_TREE_CYCLE"
  | "DATASET_TREE_REQUIRED"
  | "DATASET_VERSION_MISSING"
  | "DIALOG_MISMATCH"
  | "DOWNLOAD_FAILED"
  | "DOWNLOAD_PROVIDER_REQUIRED"
  | "DUPLICATE_LOCAL_CREDENTIAL"
  | "DUPLICATE_PAGE_KEY"
  | "EVENT_TIMEOUT"
  | "EXECUTION_CONTEXT_MISMATCH"
  | "EXECUTION_CONTEXT_PROVIDER_REQUIRED"
  | "EXECUTION_ERROR"
  | "EXTRACTION_MISSING"
  | "EXTRACTION_TYPE_MISMATCH"
  | "FILE_PROVIDER_REQUIRED"
  | "FIXTURE_CONFLICT"
  | "FIXTURE_IDENTITY_REQUIRED"
  | "FIXTURE_INPUT_INVALID"
  | "FIXTURE_OUTPUT_INVALID"
  | "FIXTURE_PROVIDER_REQUIRED"
  | "FIXTURE_REQUEST_FAILED"
  | "FIXTURE_REQUIRED"
  | "FIXTURE_RESPONSE_INVALID"
  | "IDENTITY_NOT_ALLOWED"
  | "INVALID_LOCATOR"
  | "INVALID_EXECUTION_CONTEXT"
  | "INVALID_OBSERVER"
  | "INVALID_PATH"
  | "INVALID_REDIRECT"
  | "LOCAL_CREDENTIAL_REQUIRED"
  | "NETWORK_TIMEOUT"
  | "OBSERVER_DISPOSED"
  | "OBSERVER_WINDOW_REQUIRED"
  | "ORIGIN_NOT_ALLOWED"
  | "PAGE_CLEANUP_FAILED"
  | "PAGE_CLEANUP_UNAVAILABLE"
  | "PAGE_PREPARE_FAILED"
  | "PERSISTENCE_CHECKPOINT_FAILED"
  | "READ_ONLY_QUERY_REQUIRED"
  | "REDACTION_PROVIDER_REQUIRED"
  | "REDIRECT_LIMIT"
  | "REQUEST_COUNT_MISMATCH"
  | "RESPONSE_ASSERTION_FAILED"
  | "ROLE_NOT_FOUND"
  | "SECRET_VERSION_MISMATCH"
  | "SSO_AUTHENTICATION_FAILED"
  | "SSO_CHALLENGE_REQUIRED"
  | "SSO_FLOW_INVALID"
  | "SSO_ORIGIN_NOT_ALLOWED"
  | "SSO_SCOPE_UNAVAILABLE"
  | "SOURCE_UNAVAILABLE"
  | "TARGET_NOT_FOUND"
  | "UNEXPECTED_DIALOG"
  | "UNKNOWN_DATASET_ALIAS"
  | "UNKNOWN_DATASET_FIELD"
  | "UNKNOWN_PAGE_KEY"
  | "UNKNOWN_TARGET"
  | "VERIQ_BROWSER_CONNECTION_FAILED"
  | "VERIQ_BROWSER_GUARD_RESTORE_CONFLICT"
  | "VERIQ_BROWSER_GUARD_RESTORE_FAILED"
  | "WRITE_REDIRECT_FORBIDDEN";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "Key".
 */
export type Key = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "Version".
 */
export type Version = string;
/**
 * Interpolated DSL string. Only {{data.identifier}} and {{vars.identifier}} dotted bindings are supported; arbitrary
 * executable expressions are rejected. Never use for inert evidence or diagnostics.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "SafeString".
 */
export type SafeString = string;
/**
 * Inert portable JSON. Strings are literal, including arbitrary braces and invalid DSL expressions; consumers must
 * never evaluate or recursively interpolate this type.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "JsonValue".
 */
export type JsonValue =
  | null
  | boolean
  | string
  | number
  | JsonValue[]
  | {
      [k: string]: JsonValue;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ValueType".
 */
export type ValueType = "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "Timeout".
 */
export type Timeout = number;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "Pointer".
 */
export type Pointer = string;
export type Path = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "HttpUrl".
 */
export type HttpUrl = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "SourceRef".
 */
export type SourceRef = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ResponseRef".
 */
export type ResponseRef = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequestRef".
 */
export type RequestRef = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "HttpMethod".
 */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "Browser".
 */
export type Browser = "chromium" | "firefox" | "webkit";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ResourceKind".
 */
export type ResourceKind =
  "CASE" | "ELEMENT_CATALOG" | "ASSERTION" | "DATASET" | "FLOW" | "FIXTURE" | "SUITE" | "ENVIRONMENT";
/**
 * Supported RFC3339 profile: real Gregorian date, year 0001-9999, T/t separator, seconds 00-59, optional fractional
 * seconds, mandatory Z/z or numeric offset (00-23:00-59). No leap seconds, spaces or surrounding whitespace. Emit UTC
 * uppercase T/Z for server timestamps.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "Timestamp".
 */
export type Timestamp = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "Outcome".
 */
export type Outcome = "PASSED" | "FAILED" | "ERROR" | "UNSTABLE" | "CANCELLED" | "INCOMPLETE" | "SKIPPED";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationDTO".
 */
export type NotificationDTO = NotificationWorkspaceInviteDTO | NotificationAgentReplyDTO | NotificationRunDTO;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ReportCaseStatus".
 */
export type ReportCaseStatus =
  | "QUEUED"
  | "RUNNING"
  | "CANCEL_REQUESTED"
  | "FINISHED"
  | "PASSED"
  | "FAILED"
  | "ERROR"
  | "UNSTABLE"
  | "CANCELLED"
  | "INCOMPLETE"
  | "SKIPPED";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AttemptOutcome".
 */
export type AttemptOutcome = "PASSED" | "FAILED" | "ERROR" | "CANCELLED" | "INCOMPLETE" | "SKIPPED";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CleanupStatus".
 */
export type CleanupStatus = "NOT_REQUIRED" | "PENDING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "TrustStatus".
 */
export type TrustStatus = "MANAGED" | "USER_REGISTERED" | "REVOKED";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RunSource".
 */
export type RunSource = "MANAGED_CLOUD" | "CONNECTED_LOCAL" | "OFFLINE_IMPORT";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "FilePath".
 */
export type FilePath = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ObserverWindow".
 */
export type ObserverWindow =
  | {
      mode: "UNTIL_ACTION_SETTLED";
      quietMs?: number;
    }
  | {
      mode: "FIXED";
      durationMs: Timeout;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ObserverV1".
 */
export type ObserverV1 = NetworkObserverV1 | DialogObserverV1 | NewPageObserverV1 | DownloadObserverV1;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NetworkObserverV1".
 */
export type NetworkObserverV1 = {
  [k: string]: unknown;
} & {
  id: Key;
  method: HttpMethod;
  /**
   * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
   * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
   * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
   *
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "Path".
   */
  path: SafeString & Path;
  queryMatch?: BindingJsonObject;
  bodyMatch?: BindingJsonObject;
  timeoutMs?: Timeout;
  window?: ObserverWindow;
  expectedCount?: number;
  retryPolicy?: "FORBID" | "ALLOW_MATCHING_RETRIES";
};
/**
 * JSON used only in interpolated DSL fields, recursively restricted to SafeString bindings.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BindingJsonValue".
 */
export type BindingJsonValue =
  | null
  | boolean
  | SafeString
  | number
  | BindingJsonValue[]
  | {
      [k: string]: BindingJsonValue;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DialogObserverV1".
 */
export type DialogObserverV1 = {
  [k: string]: unknown;
} & {
  id: Key;
  timeoutMs?: Timeout;
  kind: "dialog";
  dialogType: "alert" | "beforeunload" | "confirm" | "prompt";
  message: SafeString;
  handling: "accept" | "dismiss";
  promptText?: SafeString;
};
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AssertionV1".
 */
export type AssertionV1 =
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "ui";
      target: Key;
      operator: "visible" | "enabled" | "checked" | "attached" | "editable";
      expected: boolean;
      pageKey?: Key;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "ui";
      target: Key;
      operator: "textEquals" | "textContains" | "valueEquals";
      expected: SafeString;
      pageKey?: Key;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "ui";
      target: Key;
      operator: "countEquals";
      expected: number;
      pageKey?: Key;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "url";
      source: "page";
      operator: "equals" | "contains";
      expected: SafeString;
      pageKey?: Key;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "httpStatus";
      source: ResponseRef;
      operator: "equals";
      expected: number;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "request";
      source: RequestRef;
      operator: "methodEquals";
      expected: HttpMethod;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "request";
      source: RequestRef;
      operator: "pathEquals";
      /**
       * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
       * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
       * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
       *
       * This interface was referenced by `ContractDefinitions`'s JSON-Schema
       * via the `definition` "Path".
       */
      expected: SafeString & Path;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "responseSchema";
      source: ResponseRef;
      operator: "matchesSchema";
      expected: JsonSchema;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "duration";
      source: SourceRef;
      operator: "lessThanOrEqual";
      expected: number;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestCount";
      source: RequestRef;
      operator: "equals";
      expected: number;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "eventually";
      query: {
        method: "GET";
        /**
         * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
         * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
         * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
         *
         * This interface was referenced by `ContractDefinitions`'s JSON-Schema
         * via the `definition` "Path".
         */
        path: SafeString & Path;
        query?: BindingJsonObject;
      };
      pointer: Pointer;
      operator: "equals";
      expected: BindingJsonValue;
      intervalMs?: number;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "template";
      versionId: Id;
      parameters?: BindingJsonObject;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "responseField";
      source: ResponseRef;
      pointer: Pointer;
      operator: "equals" | "notEquals";
      expected: BindingJsonValue;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "responseField";
      source: ResponseRef;
      pointer: Pointer;
      operator: "contains";
      expected: SafeString | BindingJsonValue[];
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "responseField";
      source: ResponseRef;
      pointer: Pointer;
      operator: "in";
      /**
       * @minItems 1
       */
      expected: [BindingJsonValue, ...BindingJsonValue[]];
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "responseField";
      source: ResponseRef;
      pointer: Pointer;
      operator: "exists";
      expected: boolean;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestField";
      source: RequestRef;
      pointer: Pointer;
      operator: "equals" | "notEquals";
      expected: BindingJsonValue;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestField";
      source: RequestRef;
      pointer: Pointer;
      operator: "contains";
      expected: SafeString | BindingJsonValue[];
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestField";
      source: RequestRef;
      pointer: Pointer;
      operator: "in";
      /**
       * @minItems 1
       */
      expected: [BindingJsonValue, ...BindingJsonValue[]];
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestField";
      source: RequestRef;
      pointer: Pointer;
      operator: "exists";
      expected: boolean;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "ui";
      target: Key;
      operator: "visible" | "enabled" | "checked" | "attached" | "editable";
      pageKey?: Key;
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "ui";
      target: Key;
      operator: "textEquals" | "textContains" | "valueEquals";
      pageKey?: Key;
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "ui";
      target: Key;
      operator: "countEquals";
      pageKey?: Key;
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "url";
      source: "page";
      operator: "equals" | "contains";
      pageKey?: Key;
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "httpStatus";
      source: ResponseRef;
      operator: "equals";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "request";
      source: RequestRef;
      operator: "methodEquals";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "request";
      source: RequestRef;
      operator: "pathEquals";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "duration";
      source: SourceRef;
      operator: "lessThanOrEqual";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestCount";
      source: RequestRef;
      operator: "equals";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "eventually";
      query: {
        method: "GET";
        /**
         * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
         * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
         * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
         *
         * This interface was referenced by `ContractDefinitions`'s JSON-Schema
         * via the `definition` "Path".
         */
        path: SafeString & Path;
        query?: BindingJsonObject;
      };
      pointer: Pointer;
      operator: "equals";
      intervalMs?: number;
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "responseField";
      source: ResponseRef;
      pointer: Pointer;
      operator: "equals" | "notEquals";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "responseField";
      source: ResponseRef;
      pointer: Pointer;
      operator: "contains";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "responseField";
      source: ResponseRef;
      pointer: Pointer;
      operator: "in";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "responseField";
      source: ResponseRef;
      pointer: Pointer;
      operator: "exists";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestField";
      source: RequestRef;
      pointer: Pointer;
      operator: "equals" | "notEquals";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestField";
      source: RequestRef;
      pointer: Pointer;
      operator: "contains";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestField";
      source: RequestRef;
      pointer: Pointer;
      operator: "in";
      datasetExpected: DatasetQuery;
    }
  | {
      id: Key;
      severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      expectedSource: string;
      timeoutMs?: Timeout;
      type: "requestField";
      source: RequestRef;
      pointer: Pointer;
      operator: "exists";
      datasetExpected: DatasetQuery;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetQuery".
 */
export type DatasetQuery =
  | {
      parameters?: BindingJsonObject;
      alias: Key;
      op: "field";
      key: BindingJsonValue;
      field: Key;
    }
  | {
      parameters?: BindingJsonObject;
      alias: Key;
      op: "contains";
      key: BindingJsonValue;
    }
  | {
      parameters?: BindingJsonObject;
      alias: Key;
      op: "filter";
      field: Key;
      equals: BindingJsonValue;
      select: Key;
    }
  | {
      parameters?: BindingJsonObject;
      alias: Key;
      op: "path";
      key: BindingJsonValue;
    }
  | {
      parameters?: BindingJsonObject;
      alias: Key;
      op: "children";
      parentKey: BindingJsonValue;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "StepV1".
 */
export type StepV1 =
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "goto";
      /**
       * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
       * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
       * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
       *
       * This interface was referenced by `ContractDefinitions`'s JSON-Schema
       * via the `definition` "Path".
       */
      path: SafeString & Path;
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "click";
      target: Key;
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "check";
      target: Key;
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "uncheck";
      target: Key;
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "fill";
      target: Key;
      value: SafeString;
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "press";
      target: Key;
      /**
       * Interpolated DSL string. Only {{data.identifier}} and {{vars.identifier}} dotted bindings are supported;
       * arbitrary executable expressions are rejected. Never use for inert evidence or diagnostics.
       */
      value: string;
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "selectOption";
      target: Key;
      value: SafeString | [SafeString, ...SafeString[]];
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "upload";
      target: Key;
      /**
       * @minItems 1
       */
      value: [FilePath, ...FilePath[]];
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "reload";
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "apiRequest";
      method: HttpMethod;
      /**
       * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
       * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
       * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
       *
       * This interface was referenced by `ContractDefinitions`'s JSON-Schema
       * via the `definition` "Path".
       */
      path: SafeString & Path;
      query?: BindingJsonObject;
      body?: BindingJsonValue;
      headers?: {
        [k: string]: SafeString;
      };
      pageKey?: Key;
    }
  | {
      id: Key;
      critical?: boolean;
      /**
       * @minItems 0
       */
      beforeAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      observers?: ObserverV1[];
      /**
       * @minItems 0
       */
      afterAssertions?: AssertionV1[];
      /**
       * @minItems 0
       */
      extract?: ExtractionV1[];
      timeoutMs?: Timeout;
      failurePolicy?: "STOP_CASE" | "CONTINUE";
      action: "callFlow";
      versionId: Id;
      parameters?: BindingJsonObject;
      pageKey?: Key;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "LocatorV1".
 */
export type LocatorV1 =
  | {
      by: "veriqId";
      value: Key;
    }
  | {
      by: "role";
      role:
        | "alert"
        | "alertdialog"
        | "application"
        | "article"
        | "banner"
        | "blockquote"
        | "button"
        | "caption"
        | "cell"
        | "checkbox"
        | "code"
        | "columnheader"
        | "combobox"
        | "complementary"
        | "contentinfo"
        | "definition"
        | "deletion"
        | "dialog"
        | "directory"
        | "document"
        | "emphasis"
        | "feed"
        | "figure"
        | "form"
        | "generic"
        | "grid"
        | "gridcell"
        | "group"
        | "heading"
        | "img"
        | "insertion"
        | "link"
        | "list"
        | "listbox"
        | "listitem"
        | "log"
        | "main"
        | "marquee"
        | "math"
        | "meter"
        | "menu"
        | "menubar"
        | "menuitem"
        | "menuitemcheckbox"
        | "menuitemradio"
        | "navigation"
        | "none"
        | "note"
        | "option"
        | "paragraph"
        | "presentation"
        | "progressbar"
        | "radio"
        | "radiogroup"
        | "region"
        | "row"
        | "rowgroup"
        | "rowheader"
        | "scrollbar"
        | "search"
        | "searchbox"
        | "separator"
        | "slider"
        | "spinbutton"
        | "status"
        | "strong"
        | "subscript"
        | "superscript"
        | "switch"
        | "tab"
        | "table"
        | "tablist"
        | "tabpanel"
        | "term"
        | "textbox"
        | "time"
        | "timer"
        | "toolbar"
        | "tooltip"
        | "tree"
        | "treegrid"
        | "treeitem";
      name?: SafeString;
      exact?: boolean;
    }
  | {
      by: "css" | "xpath";
      /**
       * Fixed selector expression. Bindings and cross-engine chains are not supported.
       */
      value: string;
    }
  | {
      by: "text" | "label" | "placeholder";
      value: SafeString;
      /**
       * Defaults to true for new text-based locator kinds.
       */
      exact?: boolean;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DataRowV2".
 */
export type DataRowV2 = DataRowV1 | TreeDataRowV2;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetSignatureInput".
 */
export type DatasetSignatureInput =
  | {
      op: "QUERY" | "PATH" | "BODY" | "METHOD" | "TIMESTAMP";
    }
  | {
      op: "PARAMETER";
      name: Key;
    }
  | {
      op: "LITERAL";
      value: string;
    }
  | {
      op: "PERCENT_ENCODE" | "SHA256" | "BASE64";
      input: DatasetSignatureInput;
    }
  | {
      op: "JOIN";
      separator: string;
      /**
       * @maxItems 16
       */
      parts:
        | []
        | [DatasetSignatureInput]
        | [DatasetSignatureInput, DatasetSignatureInput]
        | [DatasetSignatureInput, DatasetSignatureInput, DatasetSignatureInput]
        | [DatasetSignatureInput, DatasetSignatureInput, DatasetSignatureInput, DatasetSignatureInput]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ]
        | [
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput,
            DatasetSignatureInput
          ];
    }
  | {
      op: "SORTED_QUERY";
      /**
       * @maxItems 64
       */
      names?: string[];
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetHttpAuth".
 */
export type DatasetHttpAuth =
  | {
      kind: "NONE";
    }
  | {
      kind: "BEARER" | "BASIC";
      secretRef: Key | null;
      secretVersionId: Id | null;
    }
  | {
      kind: "SIGNED";
      secretRef: Key | null;
      secretVersionId: Id | null;
      header: string;
      algorithm: "HMAC_SHA256" | "AES256_GCM";
      input: DatasetSignatureInput;
    }
  | {
      kind: "API_KEY";
      header: string;
      secretRef: Key | null;
      secretVersionId: Id | null;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetV2".
 */
export type DatasetV2 =
  | {
      schemaVersion: "2.0";
      shape: "TABLE";
      fields: DatasetFieldsV2;
      source: {
        kind: "STATIC";
        rows: DataRowV1[];
      };
    }
  | {
      schemaVersion: "2.0";
      shape: "TREE";
      fields: DatasetFieldsV2;
      source: {
        kind: "STATIC";
        rows: TreeDataRowV2[];
      };
    }
  | {
      schemaVersion: "2.0";
      shape: "TABLE" | "TREE";
      fields: DatasetFieldsV2;
      source: DatasetHttpSource;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetDocument".
 */
export type DatasetDocument = DatasetV1 | DatasetV2;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ResourceDocumentV1".
 */
export type ResourceDocumentV1 =
  | {
      kind: "CASE";
      document: CaseDslV1;
    }
  | {
      kind: "ELEMENT_CATALOG";
      document: ElementCatalogV1;
    }
  | {
      kind: "ASSERTION";
      document: AssertionTemplateV1;
    }
  | {
      kind: "DATASET";
      document: DatasetDocument;
    }
  | {
      kind: "FLOW";
      document: FlowV1;
    }
  | {
      kind: "FIXTURE";
      document: FixtureV1;
    }
  | {
      kind: "SUITE";
      document: SuiteV1;
    }
  | {
      kind: "ENVIRONMENT";
      document: EnvironmentV1;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AssetVersionV1".
 */
export type AssetVersionV1 =
  | {
      resourceId: Id;
      versionId: Id;
      kind: "CASE";
      sha256: Sha256;
      document: CaseDslV1;
    }
  | {
      resourceId: Id;
      versionId: Id;
      kind: "ELEMENT_CATALOG";
      sha256: Sha256;
      document: ElementCatalogV1;
    }
  | {
      resourceId: Id;
      versionId: Id;
      kind: "ASSERTION_TEMPLATE";
      sha256: Sha256;
      document: AssertionTemplateV1;
    }
  | {
      resourceId: Id;
      versionId: Id;
      kind: "DATASET";
      sha256: Sha256;
      document: DatasetDocument;
    }
  | {
      resourceId: Id;
      versionId: Id;
      kind: "FLOW";
      sha256: Sha256;
      document: FlowV1;
    }
  | {
      resourceId: Id;
      versionId: Id;
      kind: "FIXTURE";
      sha256: Sha256;
      document: FixtureV1;
    }
  | {
      resourceId: Id;
      versionId: Id;
      kind: "SUITE";
      sha256: Sha256;
      document: SuiteV1;
    }
  | {
      resourceId: Id;
      versionId: Id;
      kind: "ENVIRONMENT";
      sha256: Sha256;
      document: EnvironmentV1;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AssetSnapshotV1".
 */
export type AssetSnapshotV1 = {
  [k: string]: unknown;
} & {
  schemaVersion: "1.0";
  workspaceId: Id;
  sourceHash: Sha256;
  engineVersion: Version;
  /**
   * @minItems 0
   */
  entryCaseVersionIds: Id[];
  /**
   * @minItems 1
   */
  assets: [AssetVersionV1, ...AssetVersionV1[]];
  validationTarget?: ValidationTargetV1;
  /**
   * @maxItems 100
   */
  authAdapters?: AuthAdapterVersionV1[];
};
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AuthAdapterConfigV1".
 */
export type AuthAdapterConfigV1 =
  | {
      kind: "HTTP_BEARER";
      /**
       * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
       * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
       * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
       *
       * This interface was referenced by `ContractDefinitions`'s JSON-Schema
       * via the `definition` "Path".
       */
      identityPath: SafeString & Path;
      identityPointer: string;
    }
  | {
      kind: "HTTP_SESSION";
      /**
       * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
       * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
       * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
       *
       * This interface was referenced by `ContractDefinitions`'s JSON-Schema
       * via the `definition` "Path".
       */
      loginPath: SafeString & Path;
      /**
       * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
       * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
       * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
       *
       * This interface was referenced by `ContractDefinitions`'s JSON-Schema
       * via the `definition` "Path".
       */
      identityPath: SafeString & Path;
      identityPointer: string;
    }
  | BrowserLoginConfigV1;
export type BrowserLoginPath = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BrowserLoginOrigin".
 */
export type BrowserLoginOrigin = string;
export type BrowserLoginLabel = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CompiledAssetBundle".
 */
export type CompiledAssetBundle = {
  [k: string]: unknown;
} & {
  schemaVersion: "1.0";
  sourceHash: Sha256;
  engineVersion: Version;
  compilerVersion: Version;
  runnerSdkVersion: Version;
  /**
   * @minItems 0
   */
  entrypoints: CaseEntrypointV1[];
  /**
   * @minItems 1
   */
  files: [FileEntry, ...FileEntry[]];
  /**
   * @minItems 1
   */
  dependencies: [DependencyVersion, ...DependencyVersion[]];
  validationOnly?: boolean;
};
/**
 * The VeriQ Runtime capability contract allows only linux/x64, win32/x64, darwin/x64, and darwin/arm64; the minimum OS
 * for Mac targets is macOS15, but contract acceptance does not mean the device passes native execution, process
 * supervision, credential, or installation acceptance.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RuntimeCapabilitiesV1".
 */
export type RuntimeCapabilitiesV1 = {
  engineVersion: Version;
  os: "linux" | "win32" | "darwin";
  arch: "x64" | "arm64";
  /**
   * @minItems 0
   */
  browsers: Browser[];
  /**
   * @minItems 1
   */
  jobKinds?: ["TEST" | "VALIDATE" | "CLEANUP", ...("TEST" | "VALIDATE" | "CLEANUP")[]];
  httpDatasets?: "1.0";
  connectedDatasets?: "2.0";
} & RuntimeCapabilitiesV11;
export type RuntimeCapabilitiesV11 =
  | {
      os: "linux";
      arch: "x64";
    }
  | {
      os: "win32";
      arch: "x64";
    }
  | {
      os: "darwin";
      arch: "x64";
    }
  | {
      os: "darwin";
      arch: "arm64";
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "JobManifestV1".
 */
export type JobManifestV1 = TestJobManifestV1 | ValidateJobManifestV1 | CleanupJobManifestV1;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ExecutionEventV1".
 */
export type ExecutionEventV1 =
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId?: Key;
      assertionId?: Key;
      type: "ATTEMPT_STARTED";
      payload: {
        engineVersion: Version;
        /**
         * Chromium version observed during the online Runtime's startup check.
         */
        browserVersion?: string;
        sourceHash: Sha256;
      };
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId?: Key;
      assertionId?: Key;
      type: "PHASE_CHANGED";
      payload: {
        phase: "LEASED" | "PREPARING" | "RUNNING" | "CLEANING" | "FINALIZING" | "FINISHED";
      };
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId: Key;
      assertionId?: Key;
      type: "STEP_STARTED";
      payload: {};
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId: Key;
      assertionId?: Key;
      type: "STEP_FINISHED";
      payload: StepFinishedPayloadV1;
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId: Key;
      assertionId: Key;
      type: "ASSERTION_RESULT";
      payload: AssertionResultPayloadV1;
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId: Key;
      assertionId?: Key;
      type: "OBSERVER_RESULT";
      payload: ObserverResultPayloadV1;
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId: Key;
      assertionId?: Key;
      type: "VARIABLE_EXTRACTED";
      payload: {
        name: Key;
        valueType: ValueType;
      };
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId?: Key;
      assertionId?: Key;
      type: "LOG";
      payload: {
        level: "DEBUG" | "INFO" | "WARN" | "ERROR";
        message: DiagnosticText;
      };
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId?: Key;
      assertionId?: Key;
      type: "CLEANUP_RESULT";
      payload: {
        cleanupStatus: CleanupStatus;
        errorCode?: Key;
      };
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId?: Key;
      assertionId?: Key;
      type: "ARTIFACT_CREATED";
      payload: {
        artifactId: Id;
        file: EvidenceFileEntryV1;
        kind: "SCREENSHOT" | "TRACE" | "HTML" | "JUNIT" | "LOG" | "SOURCE" | "MANIFEST" | "DOWNLOAD";
      };
    }
  | {
      schemaVersion: "1.0";
      attemptId: Id;
      sequence: number;
      timestamp: Timestamp;
      stepId?: Key;
      assertionId?: Key;
      type: "ATTEMPT_FINISHED";
      payload: {
        outcome: AttemptOutcome;
        cleanupStatus: CleanupStatus;
        authentication?: BrowserLoginResultV1;
      };
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DurationMs".
 */
export type DurationMs = number;
/**
 * Literal diagnostic/evidence text; retain invalid expressions verbatim and never evaluate or interpolate it.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DiagnosticText".
 */
export type DiagnosticText = string;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ActualValueV1".
 */
export type ActualValueV1 =
  | {
      present: false;
    }
  | {
      present: true;
      value: JsonValue;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ArtifactSensitivity".
 */
export type ArtifactSensitivity = "REDACTED" | "CREDENTIAL_RESTRICTED";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ProcessStopScope".
 */
export type ProcessStopScope = "FULL_DESCENDANT_TREE" | "CONTROLLED_WORKER_BROWSER" | "NO_PROCESS_SPAWNED";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ValidateCompletionManifestV1".
 */
export type ValidateCompletionManifestV1 = ValidateSuccessCompletionManifestV1 | ValidateFailureCompletionManifestV1;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CompletionManifestV1".
 */
export type CompletionManifestV1 =
  TestCompletionManifestV1 | ValidateCompletionManifestV1 | CleanupCompletionManifestV1;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DeviceRotationRequest".
 */
export type DeviceRotationRequest =
  | {}
  | {
      clientRequestId: Id;
      replacementToken: string;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BundleSelectionV1".
 */
export type BundleSelectionV1 = {
  [k: string]: unknown;
} & {
  /**
   * @minItems 1
   * @maxItems 100
   */
  caseVersionIds?: [Id, ...Id[]];
  suiteVersionId?: Id;
  environmentVersionId: Id;
  validationStatus: "VALIDATED" | "UNVALIDATED_DEBUG";
  draftValidationJobId?: Id;
} & BundleSelectionV11;
export type BundleSelectionV11 =
  | {
      caseVersionIds: unknown;
    }
  | {
      suiteVersionId: unknown;
    }
  | {
      draftValidationJobId: unknown;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ConnectedSourceSnapshotV2".
 */
export type ConnectedSourceSnapshotV2 = {
  [k: string]: unknown;
} & {
  schemaVersion: "2.0";
  workspaceId: Id;
  sourceHash: Sha256;
  engineVersion: Version;
  /**
   * @minItems 0
   */
  entryCaseVersionIds: Id[];
  /**
   * @minItems 1
   */
  assets: [
    (
      | {
          resourceId: Id;
          versionId: Id;
          kind: "CASE";
          sha256: Sha256;
          document: CaseDslV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "ELEMENT_CATALOG";
          sha256: Sha256;
          document: ElementCatalogV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "ASSERTION_TEMPLATE";
          sha256: Sha256;
          document: AssertionTemplateV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "FLOW";
          sha256: Sha256;
          document: FlowV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "FIXTURE";
          sha256: Sha256;
          document: FixtureV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "SUITE";
          sha256: Sha256;
          document: SuiteV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "ENVIRONMENT";
          sha256: Sha256;
          document: EnvironmentV1;
        }
      | ConnectedDatasetV2
    ),
    ...(
      | {
          resourceId: Id;
          versionId: Id;
          kind: "CASE";
          sha256: Sha256;
          document: CaseDslV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "ELEMENT_CATALOG";
          sha256: Sha256;
          document: ElementCatalogV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "ASSERTION_TEMPLATE";
          sha256: Sha256;
          document: AssertionTemplateV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "FLOW";
          sha256: Sha256;
          document: FlowV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "FIXTURE";
          sha256: Sha256;
          document: FixtureV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "SUITE";
          sha256: Sha256;
          document: SuiteV1;
        }
      | {
          resourceId: Id;
          versionId: Id;
          kind: "ENVIRONMENT";
          sha256: Sha256;
          document: EnvironmentV1;
        }
      | ConnectedDatasetV2
    )[]
  ];
  validationTarget?: ValidationTargetV1;
  /**
   * @maxItems 100
   */
  authAdapters?: AuthAdapterVersionV1[];
  originalSha256: Sha256;
};
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "StaticDatasetSelection".
 */
export type StaticDatasetSelection =
  | {
      selection: "VALIDATION_SOURCE";
    }
  | {
      selection: "DATASET";
      versionId: Id;
    }
  | {
      selection: "ROW";
      versionId: Id;
      rowKey: Key;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ManualExecutionState".
 */
export type ManualExecutionState = "PENDING" | "IN_PROGRESS" | "PASSED" | "FAILED" | "BLOCKED";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ManualStepOutcome".
 */
export type ManualStepOutcome = "PASSED" | "FAILED" | "BLOCKED";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "TestDefectState".
 */
export type TestDefectState = "OPEN" | "IN_PROGRESS" | "READY_FOR_RETEST" | "CLOSED";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DefectAttachmentUpload".
 */
export type DefectAttachmentUpload =
  | {
      name: string;
      uploadId: Id;
      sha256: Sha256;
    }
  | {
      name: string;
      /**
       * Standard Base64 for at most 10 MiB of original bytes.
       */
      dataBase64: string;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "TestDefectCreate".
 */
export type TestDefectCreate = {
  requestId: Id;
  title: string;
  description: string;
  issueKey?: string;
  manualExecutionId?: Id;
  caseExecutionId?: Id;
  /**
   * @maxItems 10
   */
  attachments?:
    | []
    | [DefectAttachmentUpload]
    | [DefectAttachmentUpload, DefectAttachmentUpload]
    | [DefectAttachmentUpload, DefectAttachmentUpload, DefectAttachmentUpload]
    | [DefectAttachmentUpload, DefectAttachmentUpload, DefectAttachmentUpload, DefectAttachmentUpload]
    | [
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload
      ]
    | [
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload
      ]
    | [
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload
      ]
    | [
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload
      ]
    | [
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload
      ]
    | [
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload,
        DefectAttachmentUpload
      ];
} & TestDefectCreate1;
export type TestDefectCreate1 =
  | {
      manualExecutionId: Id;
    }
  | {
      caseExecutionId: Id;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementLocation".
 */
export type RequirementLocation =
  | {
      line: number;
    }
  | {
      sheet: string;
      cell: string;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionWrite".
 */
export type EvidenceConnectionWrite =
  | {
      name: string;
      enabled: boolean;
      kind: "LOCAL";
      settings: EvidenceConnectionLocalSettings;
      secret?: string | null;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "ELK";
      settings: EvidenceConnectionElkSettings;
      secret?: string | null;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "SSH";
      settings: EvidenceConnectionSshSettings;
      secret?: string | null;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "GIT";
      settings: EvidenceConnectionGitSettings;
      secret?: string | null;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "DATABASE";
      settings: EvidenceConnectionDatabaseSettings;
      secret?: string | null;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionUpdate".
 */
export type EvidenceConnectionUpdate =
  | {
      name: string;
      enabled: boolean;
      kind: "LOCAL";
      settings: EvidenceConnectionLocalSettings;
      revision: number;
      secret?: string | null;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "ELK";
      settings: EvidenceConnectionElkSettings;
      revision: number;
      secret?: string | null;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "SSH";
      settings: EvidenceConnectionSshSettings;
      revision: number;
      secret?: string | null;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "GIT";
      settings: EvidenceConnectionGitSettings;
      revision: number;
      secret?: string | null;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "DATABASE";
      settings: EvidenceConnectionDatabaseSettings;
      revision: number;
      secret?: string | null;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionDTO".
 */
export type EvidenceConnectionDTO =
  | {
      name: string;
      enabled: boolean;
      kind: "LOCAL";
      settings: EvidenceConnectionLocalSettings;
      id: Id;
      revision: number;
      credentialConfigured: boolean;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "ELK";
      settings: EvidenceConnectionElkSettings;
      id: Id;
      revision: number;
      credentialConfigured: boolean;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "SSH";
      settings: EvidenceConnectionSshSettings;
      id: Id;
      revision: number;
      credentialConfigured: boolean;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "GIT";
      settings: EvidenceConnectionGitSettings;
      id: Id;
      revision: number;
      credentialConfigured: boolean;
    }
  | {
      name: string;
      enabled: boolean;
      kind: "DATABASE";
      settings: EvidenceConnectionDatabaseSettings;
      id: Id;
      revision: number;
      credentialConfigured: boolean;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementUpload".
 */
export type RequirementUpload =
  | {
      name: string;
      mediaType:
        | "text/markdown"
        | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        | "application/x-xmind";
      uploadId: Id;
      sha256: Sha256;
    }
  | {
      name: string;
      mediaType:
        | "text/markdown"
        | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        | "application/x-xmind";
      dataBase64: string;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementDocumentImport".
 */
export type RequirementDocumentImport = {
  requestId: Id;
  key: string;
  title: string;
  file?: RequirementUpload;
  /**
   * @minItems 1
   * @maxItems 10
   */
  files?:
    | [RequirementUpload]
    | [RequirementUpload, RequirementUpload]
    | [RequirementUpload, RequirementUpload, RequirementUpload]
    | [RequirementUpload, RequirementUpload, RequirementUpload, RequirementUpload]
    | [RequirementUpload, RequirementUpload, RequirementUpload, RequirementUpload, RequirementUpload]
    | [RequirementUpload, RequirementUpload, RequirementUpload, RequirementUpload, RequirementUpload, RequirementUpload]
    | [
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload
      ]
    | [
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload
      ]
    | [
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload
      ]
    | [
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload,
        RequirementUpload
      ];
} & RequirementDocumentImport1;
export type RequirementDocumentImport1 =
  | {
      file: unknown;
    }
  | {
      files: unknown;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentAttachmentMediaType".
 */
export type AgentAttachmentMediaType = "text/plain" | "text/markdown" | "text/csv" | "image/png" | "image/jpeg";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentAttachmentUpload".
 */
export type AgentAttachmentUpload =
  | {
      name: string;
      mediaType: AgentAttachmentMediaType;
      uploadId: Id;
      sha256: Sha256;
    }
  | {
      name: string;
      mediaType: AgentAttachmentMediaType;
      /**
       * Standard Base64 file bytes. Each attachment is at most 10 MiB decoded.
       */
      dataBase64: string;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentDelegationMode".
 */
export type AgentDelegationMode = "AUTO" | "SUBAGENT" | "MAIN";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentDraftOperations".
 */
export type AgentDraftOperations =
  | {
      type: "CANCEL_RUN" | "RERUN_RUN";
      sourceRunId: Id;
    }
  | {
      type: "VALIDATE_RESOURCE";
      resourceId: Id;
      revision: number;
    }
  | {
      type: "PUBLISH_RESOURCE";
      resourceId: Id;
      revision: number;
      validationJobId: Id;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentWorkspaceCapability".
 */
export type AgentWorkspaceCapability =
  | "ENVIRONMENT"
  | "FIXTURE"
  | "HTTP_DATASET"
  | "AUTH_CREDENTIALS"
  | "DEVICE_ACCESS"
  | "DEVICE_CREDENTIAL_DELIVERY"
  | "CI_PLAN_TOKENS"
  | "WORKSPACE_MEMBERS"
  | "AI_PROVIDERS"
  | "NOTIFICATION_INBOX"
  | "WORKSPACE_ARCHIVE"
  | "REPORT_EVIDENCE"
  | "WORKSPACE_AUDIT"
  | "LOCAL_RETENTION";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentConfigurableResourceKind".
 */
export type AgentConfigurableResourceKind = "CASE" | "SUITE" | "DATASET" | "ELEMENT_CATALOG" | "ASSERTION" | "FLOW";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentDomain".
 */
export type AgentDomain = "AUTO" | "TEST_DESIGN" | "EXECUTION_REPORT" | "DEFECT_REPAIR";
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentRunSelection".
 */
export type AgentRunSelection =
  | {
      /**
       * @minItems 1
       * @maxItems 100
       */
      caseVersionIds: [Id, ...Id[]];
      environmentVersionId: Id;
      /**
       * @minItems 1
       * @maxItems 3
       */
      browsers: [Browser] | [Browser, Browser] | [Browser, Browser, Browser];
      /**
       * @minItems 1
       * @maxItems 20
       */
      runtimeIds:
        | [Id]
        | [Id, Id]
        | [Id, Id, Id]
        | [Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id];
      /**
       * @minItems 1
       * @maxItems 32
       */
      roleKeys: [string, ...string[]];
      maxRetries?: number;
    }
  | {
      suiteVersionId: Id;
      environmentVersionId: Id;
      /**
       * @minItems 1
       * @maxItems 3
       */
      browsers: [Browser] | [Browser, Browser] | [Browser, Browser, Browser];
      /**
       * @minItems 1
       * @maxItems 20
       */
      runtimeIds:
        | [Id]
        | [Id, Id]
        | [Id, Id, Id]
        | [Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
        | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id];
      /**
       * @minItems 1
       * @maxItems 32
       */
      roleKeys: [string, ...string[]];
      maxRetries?: number;
    };
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentProposal".
 */
export type AgentProposal =
  | {
      type: "SAVE_PLAN";
      planId?: Id;
      plan: AgentPlanPreview;
      previousPlan?: AgentPlanPreview;
    }
  | {
      type: "TRIGGER_PLAN";
      planId: Id;
      planRevision: number;
      triggerInput?: {
        buildSha?: string;
        reason?: string;
      };
      delegateRun?: boolean;
      analyzeRun?: boolean;
    }
  | {
      type: "RUN_ONCE";
      selection: AgentRunSelection;
      planId?: Id;
      planRevision?: number;
      delegateRun?: boolean;
      analyzeRun?: boolean;
    }
  | AgentResourceDraftProposal
  | {
      type: "CANCEL_RUN";
      sourceRunId: Id;
      sourceSnapshotHash: string;
    }
  | {
      type: "RERUN_RUN";
      sourceRunId: Id;
      sourceSnapshotHash: string;
    }
  | AgentValidateResourceProposal
  | AgentPublishResourceProposal
  | AgentResourceBatchProposal;
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentReceipt".
 */
export type AgentReceipt =
  | {
      type: "SAVE_PLAN";
      planId: Id;
      planRevision: number;
    }
  | {
      type: "TRIGGER_PLAN";
      planId: Id;
      planRevision: number;
      runId: Id;
      decision: "ENQUEUED" | "REUSED" | "SKIPPED";
    }
  | {
      type: "RUN_ONCE";
      runId: Id;
    }
  | AgentResourceDraftReceipt
  | AgentValidateResourceReceipt
  | AgentPublishResourceReceipt
  | {
      type: "CANCEL_RUN";
      runId: Id;
    }
  | {
      type: "RERUN_RUN";
      sourceRunId: Id;
      runId: Id;
    }
  | AgentResourceBatchReceipt;

export interface ContractDefinitions {
  Id?: Id;
  Sha256?: Sha256;
  ProtectedExecutionErrorCode?: ProtectedExecutionErrorCode;
  Key?: Key;
  Version?: Version;
  SafeString?: SafeString;
  JsonValue?: JsonValue;
  JsonObject?: JsonObject;
  JsonSchema?: JsonSchema;
  ValueType?: ValueType;
  ParameterTypes?: ParameterTypes;
  Timeout?: Timeout;
  Pointer?: Pointer;
  /**
   * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
   * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
   * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
   *
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "Path".
   */
  Path?: SafeString & Path;
  HttpUrl?: HttpUrl;
  SourceRef?: SourceRef;
  ResponseRef?: ResponseRef;
  RequestRef?: RequestRef;
  HttpMethod?: HttpMethod;
  Browser?: Browser;
  ResourceKind?: ResourceKind;
  NotificationWorkspaceInviteDTO?: NotificationWorkspaceInviteDTO;
  NotificationAgentReplyDTO?: NotificationAgentReplyDTO;
  NotificationRunDTO?: NotificationRunDTO;
  NotificationDTO?: NotificationDTO;
  NotificationInboxDTO?: NotificationInboxDTO;
  NotificationReadAllRequest?: NotificationReadAllRequest;
  NotificationReadAllDTO?: NotificationReadAllDTO;
  NotificationAcceptDTO?: NotificationAcceptDTO;
  NotificationAgentSeenRequest?: NotificationAgentSeenRequest;
  NotificationAgentSeenDTO?: NotificationAgentSeenDTO;
  NotificationInboxEvent?: NotificationInboxEvent;
  NotificationAuthorizationEvent?: NotificationAuthorizationEvent;
  Outcome?: Outcome;
  ReportCaseStatus?: ReportCaseStatus;
  AttemptOutcome?: AttemptOutcome;
  CleanupStatus?: CleanupStatus;
  TrustStatus?: TrustStatus;
  RunSource?: RunSource;
  FilePath?: FilePath;
  FileEntry?: FileEntry;
  DependencyVersion?: DependencyVersion;
  ObserverWindow?: ObserverWindow;
  ObserverV1?: ObserverV1;
  ExtractionV1?: ExtractionV1;
  AssertionV1?: AssertionV1;
  StepV1?: StepV1;
  CaseDslV1?: CaseDslV1;
  LocatorV1?: LocatorV1;
  CatalogElementV1?: CatalogElementV1;
  ElementCatalogV1?: ElementCatalogV1;
  AssertionTemplateV1?: AssertionTemplateV1;
  DataRowV1?: DataRowV1;
  DatasetV1?: DatasetV1;
  DataFieldV2?: DataFieldV2;
  DatasetFieldsV2?: DatasetFieldsV2;
  TreeDataRowV2?: TreeDataRowV2;
  DataRowV2?: DataRowV2;
  DatasetSignatureInput?: DatasetSignatureInput;
  DatasetHttpAuth?: DatasetHttpAuth;
  DatasetHttpMapping?: DatasetHttpMapping;
  DatasetHttpSource?: DatasetHttpSource;
  DatasetV2?: DatasetV2;
  DatasetDocument?: DatasetDocument;
  FlowV1?: FlowV1;
  FixtureEndpointV1?: FixtureEndpointV1;
  FixtureV1?: FixtureV1;
  SuiteV1?: SuiteV1;
  EnvironmentRoleV1?: EnvironmentRoleV1;
  EnvironmentV1?: EnvironmentV1;
  ResourceDocumentV1?: ResourceDocumentV1;
  AssetVersionV1?: AssetVersionV1;
  AssetSnapshotV1?: AssetSnapshotV1;
  ExecutionSnapshotV1?: ExecutionSnapshotV1;
  CompiledAssetBundle?: CompiledAssetBundle;
  RuntimeCapabilitiesV1?: RuntimeCapabilitiesV1;
  ClaimRequest?: ClaimRequest;
  ClaimDTO?: ClaimDTO;
  TestJobManifestV1?: TestJobManifestV1;
  ValidateJobManifestV1?: ValidateJobManifestV1;
  CleanupJobManifestV1?: CleanupJobManifestV1;
  JobManifestV1?: JobManifestV1;
  ExecutionEventV1?: ExecutionEventV1;
  BundleManifestV1?: BundleManifestV1;
  OfflineAttemptV1?: OfflineAttemptV1;
  OfflineResultV1?: OfflineResultV1;
  ValidationIssue?: ValidationIssue;
  HeartbeatRequest?: HeartbeatRequest;
  HeartbeatDTO?: HeartbeatDTO;
  EventBatchRequest?: EventBatchRequest;
  EventBatchDTO?: EventBatchDTO;
  FinishRequest?: FinishRequest;
  FinishDTO?: FinishDTO;
  DurationMs?: DurationMs;
  ActualValueV1?: ActualValueV1;
  StepFinishedPayloadV1?: StepFinishedPayloadV1;
  AssertionResultPayloadV1?: AssertionResultPayloadV1;
  ObserverResultPayloadV1?: ObserverResultPayloadV1;
  Timestamp?: Timestamp;
  BindingJsonValue?: BindingJsonValue;
  BindingJsonObject?: BindingJsonObject;
  DiagnosticText?: DiagnosticText;
  ValidationTargetV1?: ValidationTargetV1;
  CaseEntrypointV1?: CaseEntrypointV1;
  NetworkObserverV1?: NetworkObserverV1;
  DialogObserverV1?: DialogObserverV1;
  NewPageObserverV1?: NewPageObserverV1;
  DownloadObserverV1?: DownloadObserverV1;
  AuthAdapterConfigV1?: AuthAdapterConfigV1;
  BrowserLoginConfigV1?: BrowserLoginConfigV1;
  BrowserLoginInputLocator?: BrowserLoginInputLocator;
  BrowserLoginSubmitLocator?: BrowserLoginSubmitLocator;
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginPath".
   */
  BrowserLoginPath?: (SafeString & Path) & BrowserLoginPath;
  BrowserLoginOrigin?: BrowserLoginOrigin;
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginLabel".
   */
  BrowserLoginLabel?: SafeString & BrowserLoginLabel;
  BrowserLoginResultV1?: BrowserLoginResultV1;
  AuthAdapterVersionV1?: AuthAdapterVersionV1;
  FixtureIdentityV1?: FixtureIdentityV1;
  ArtifactSensitivity?: ArtifactSensitivity;
  EvidenceFileEntryV1?: EvidenceFileEntryV1;
  RuntimeDTO?: RuntimeDTO;
  EnrollmentDTO?: EnrollmentDTO;
  EnrollmentPreview?: EnrollmentPreview;
  DeviceCredentialsDTO?: DeviceCredentialsDTO;
  LeaseProofRequest?: LeaseProofRequest;
  ExpectedPlansV1?: ExpectedPlansV1;
  ApprovedEngineInventoryV1?: ApprovedEngineInventoryV1;
  TestCompletionManifestV1?: TestCompletionManifestV1;
  ValidateCompletionManifestV1?: ValidateCompletionManifestV1;
  CleanupCompletionManifestV1?: CleanupCompletionManifestV1;
  CompletionManifestV1?: CompletionManifestV1;
  ValidateSuccessCompletionManifestV1?: ValidateSuccessCompletionManifestV1;
  ValidateFailureCompletionManifestV1?: ValidateFailureCompletionManifestV1;
  DeviceRotationRequest?: DeviceRotationRequest;
  CompilerDiagnosticV1?: CompilerDiagnosticV1;
  ReportDisplayV1?: ReportDisplayV1;
  DatasetSummary?: DatasetSummary;
  FixtureSummary?: FixtureSummary;
  AssertionSummary?: AssertionSummary;
  ElementCatalogSummary?: ElementCatalogSummary;
  CaseSummary?: CaseSummary;
  SuiteSummary?: SuiteSummary;
  ResourceDTO?: ResourceDTO;
  ResourceVersionDTO?: ResourceVersionDTO;
  IssuerKeyV1?: IssuerKeyV1;
  IssuerTrustV1?: IssuerTrustV1;
  BundleResourcesV1?: BundleResourcesV1;
  BundleSelectionV1?: BundleSelectionV1;
  OfflineArtifactV1?: OfflineArtifactV1;
  OfflineExecutionChoicesV1?: OfflineExecutionChoicesV1;
  ProcessStopScope?: ProcessStopScope;
  DatasetBindings?: DatasetBindings;
  DatasetQuery?: DatasetQuery;
  ConnectedDatasetV2?: ConnectedDatasetV2;
  ConnectedSourceSnapshotV2?: ConnectedSourceSnapshotV2;
  ConnectedExecutionSnapshotV2?: ConnectedExecutionSnapshotV2;
  HttpDatasetSelection?: HttpDatasetSelection;
  HttpDatasetSample?: HttpDatasetSample;
  HttpDatasetResponse?: HttpDatasetResponse;
  StaticDatasetSelection?: StaticDatasetSelection;
  AgentSettingsWrite?: AgentSettingsWrite;
  AgentSettingsDTO?: AgentSettingsDTO;
  AgentSessionCreate?: AgentSessionCreate;
  AgentSessionRename?: AgentSessionRename;
  AgentSessionDTO?: AgentSessionDTO;
  ManualExecutionState?: ManualExecutionState;
  ManualStepOutcome?: ManualStepOutcome;
  ManualExecutionCreate?: ManualExecutionCreate;
  ManualStepWrite?: ManualStepWrite;
  ManualExecutionComplete?: ManualExecutionComplete;
  ManualExecutionDTO?: ManualExecutionDTO;
  TestDefectState?: TestDefectState;
  AttachmentChunk?: AttachmentChunk;
  AttachmentChunkReceipt?: AttachmentChunkReceipt;
  DefectAttachmentUpload?: DefectAttachmentUpload;
  DefectAttachmentDTO?: DefectAttachmentDTO;
  TestDefectCreate?: TestDefectCreate;
  TestDefectUpdate?: TestDefectUpdate;
  TestDefectDTO?: TestDefectDTO;
  RequirementLocation?: RequirementLocation;
  RequirementCaseLinkWrite?: RequirementCaseLinkWrite;
  EvidenceRepository?: EvidenceRepository;
  EvidenceLogSource?: EvidenceLogSource;
  EvidenceSourcesWrite?: EvidenceSourcesWrite;
  EvidenceSourcesDTO?: EvidenceSourcesDTO;
  EvidenceConnectionLocalSettings?: EvidenceConnectionLocalSettings;
  EvidenceConnectionElkSettings?: EvidenceConnectionElkSettings;
  EvidenceConnectionSshSettings?: EvidenceConnectionSshSettings;
  EvidenceConnectionGitSettings?: EvidenceConnectionGitSettings;
  DatabaseEvidenceVerify?: DatabaseEvidenceVerify;
  DatabaseEvidenceVerifyV2?: DatabaseEvidenceVerifyV2;
  DatabaseEvidencePlan?: DatabaseEvidencePlan;
  DatabaseEvidenceSnapshot?: DatabaseEvidenceSnapshot;
  DatabaseEvidencePage?: DatabaseEvidencePage;
  EvidenceDatabaseObject?: EvidenceDatabaseObject;
  EvidenceDatabaseRule?: EvidenceDatabaseRule;
  EvidenceConnectionDatabaseSettings?: EvidenceConnectionDatabaseSettings;
  EvidenceConnectionWrite?: EvidenceConnectionWrite;
  EvidenceConnectionUpdate?: EvidenceConnectionUpdate;
  EvidenceConnectionDTO?: EvidenceConnectionDTO;
  EvidenceConnectionPageDTO?: EvidenceConnectionPageDTO;
  EvidenceConnectionCheckDTO?: EvidenceConnectionCheckDTO;
  SystemLogPageDTO?: SystemLogPageDTO;
  CollectSystemLogsRequest?: CollectSystemLogsRequest;
  SystemLogCollectionDTO?: SystemLogCollectionDTO;
  DefectRepairContextDTO?: DefectRepairContextDTO;
  QualityDashboardDTO?: QualityDashboardDTO;
  RequirementEvidenceLink?: RequirementEvidenceLink;
  RequirementCaseLinkDTO?: RequirementCaseLinkDTO;
  RequirementUpload?: RequirementUpload;
  RequirementDocumentImport?: RequirementDocumentImport;
  RequirementSource?: RequirementSource;
  RequirementMarkdownUpdate?: RequirementMarkdownUpdate;
  RequirementParsingRetry?: RequirementParsingRetry;
  RequirementDocumentDTO?: RequirementDocumentDTO;
  AgentAttachmentMediaType?: AgentAttachmentMediaType;
  AgentAttachmentUpload?: AgentAttachmentUpload;
  AgentAttachmentDTO?: AgentAttachmentDTO;
  AgentAttachmentDetailsDTO?: AgentAttachmentDetailsDTO;
  AgentTask?: AgentTask;
  AgentTaskCreate?: AgentTaskCreate;
  AgentTaskCollection?: AgentTaskCollection;
  AgentDelegationMode?: AgentDelegationMode;
  AgentValidateResourceProposal?: AgentValidateResourceProposal;
  AgentPublishResourceProposal?: AgentPublishResourceProposal;
  AgentValidateResourceReceipt?: AgentValidateResourceReceipt;
  AgentPublishResourceReceipt?: AgentPublishResourceReceipt;
  AgentDraftOperations?: AgentDraftOperations;
  AgentWorkspaceCapability?: AgentWorkspaceCapability;
  AgentWorkspaceForm?: AgentWorkspaceForm;
  AgentWorkspaceFormReceipt?: AgentWorkspaceFormReceipt;
  AgentResourceBatchProposal?: AgentResourceBatchProposal;
  AgentResourceDraftReceipt?: AgentResourceDraftReceipt;
  AgentResourceBatchReceipt?: AgentResourceBatchReceipt;
  AgentDomain?: AgentDomain;
  AgentRouting?: AgentRouting;
  AgentTurnSubmit?: AgentTurnSubmit;
  AgentPlanPreview?: AgentPlanPreview;
  AgentRunSelection?: AgentRunSelection;
  AgentConfigurableResourceKind?: AgentConfigurableResourceKind;
  AgentResourceDraftProposal?: AgentResourceDraftProposal;
  AgentProposal?: AgentProposal;
  AgentReceipt?: AgentReceipt;
  AgentTurnDTO?: AgentTurnDTO;
  AgentTurnStepDTO?: AgentTurnStepDTO;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "JsonObject".
 */
export interface JsonObject {
  [k: string]: JsonValue;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "JsonSchema".
 */
export interface JsonSchema {
  [k: string]: JsonValue;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ParameterTypes".
 */
export interface ParameterTypes {
  [k: string]: ValueType;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationWorkspaceInviteDTO".
 */
export interface NotificationWorkspaceInviteDTO {
  deliverySequence?: string;
  id: Id;
  kind: "WORKSPACE_INVITED";
  workspaceId: Id;
  workspaceName: string;
  occurredAt: Timestamp;
  readAt: Timestamp | null;
  invitationId: Id;
  actorName: string;
  invitationRole: "ADMIN" | "EDITOR" | "EXECUTOR" | "VIEWER";
  invitationStatus: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED" | "UNAVAILABLE";
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationAgentReplyDTO".
 */
export interface NotificationAgentReplyDTO {
  deliverySequence?: string;
  id: Id;
  kind: "AGENT_REPLY";
  workspaceId: Id;
  workspaceName: string;
  occurredAt: Timestamp;
  readAt: Timestamp | null;
  sessionId: Id;
  turnId: Id;
  sessionTitle: string;
  /**
   * Up to 160 characters in lists. The authorized detail includes the complete reply.
   */
  preview: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationRunDTO".
 */
export interface NotificationRunDTO {
  deliverySequence?: string;
  id: Id;
  kind: "RUN_STARTED" | "RUN_FINISHED";
  workspaceId: Id;
  workspaceName: string;
  occurredAt: Timestamp;
  readAt: Timestamp | null;
  runId: Id;
  planName: string;
  outcome: Outcome | null;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationInboxDTO".
 */
export interface NotificationInboxDTO {
  deliveryRevision?: string;
  deliveryThrough?: string;
  /**
   * @maxItems 100
   */
  items: NotificationDTO[];
  unreadCount: number;
  readThrough: string;
  page: number;
  size: number;
  total: number;
  totalPages: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationReadAllRequest".
 */
export interface NotificationReadAllRequest {
  through: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationReadAllDTO".
 */
export interface NotificationReadAllDTO {
  updated: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationAcceptDTO".
 */
export interface NotificationAcceptDTO {
  workspaceId: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationAgentSeenRequest".
 */
export interface NotificationAgentSeenRequest {
  workspaceId: Id;
  sessionId: Id;
  turnId: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationAgentSeenDTO".
 */
export interface NotificationAgentSeenDTO {
  acknowledged: boolean;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationInboxEvent".
 */
export interface NotificationInboxEvent {
  revision: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NotificationAuthorizationEvent".
 */
export interface NotificationAuthorizationEvent {
  code: "AUTHENTICATION_REQUIRED";
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "FileEntry".
 */
export interface FileEntry {
  path: FilePath;
  sha256: Sha256;
  sizeBytes: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DependencyVersion".
 */
export interface DependencyVersion {
  name: string;
  version: Version;
  integrity: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BindingJsonObject".
 */
export interface BindingJsonObject {
  [k: string]: BindingJsonValue;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "NewPageObserverV1".
 */
export interface NewPageObserverV1 {
  id: Key;
  timeoutMs?: Timeout;
  kind: "newPage";
  pageKey: Key;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DownloadObserverV1".
 */
export interface DownloadObserverV1 {
  id: Key;
  timeoutMs?: Timeout;
  kind: "download";
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ExtractionV1".
 */
export interface ExtractionV1 {
  source: SourceRef;
  pointer: Pointer;
  to: Key;
  valueType: ValueType;
  required: boolean;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CaseDslV1".
 */
export interface CaseDslV1 {
  schemaVersion: "1.0";
  caseKey: Key;
  title: string;
  kind: "READ" | "WRITE";
  roleKey: Key;
  catalogVersionId: Id;
  fixtureVersionId?: Id;
  datasetVersionId?: Id;
  persistenceCheckpointStepId?: Key;
  lifecycle?: {
    /**
     * @maxItems 500
     */
    prepare?: StepV1[];
    /**
     * @maxItems 3
     */
    cleanup?:
      | []
      | [
          {
            on: "SUCCESS" | "FAILURE" | "CANCELLED";
            /**
             * @minItems 1
             * @maxItems 500
             */
            steps: [StepV1, ...StepV1[]];
          }
        ]
      | [
          {
            on: "SUCCESS" | "FAILURE" | "CANCELLED";
            /**
             * @minItems 1
             * @maxItems 500
             */
            steps: [StepV1, ...StepV1[]];
          },
          {
            on: "SUCCESS" | "FAILURE" | "CANCELLED";
            /**
             * @minItems 1
             * @maxItems 500
             */
            steps: [StepV1, ...StepV1[]];
          }
        ]
      | [
          {
            on: "SUCCESS" | "FAILURE" | "CANCELLED";
            /**
             * @minItems 1
             * @maxItems 500
             */
            steps: [StepV1, ...StepV1[]];
          },
          {
            on: "SUCCESS" | "FAILURE" | "CANCELLED";
            /**
             * @minItems 1
             * @maxItems 500
             */
            steps: [StepV1, ...StepV1[]];
          },
          {
            on: "SUCCESS" | "FAILURE" | "CANCELLED";
            /**
             * @minItems 1
             * @maxItems 500
             */
            steps: [StepV1, ...StepV1[]];
          }
        ];
  };
  /**
   * @minItems 1
   * @maxItems 500
   */
  steps: [StepV1, ...StepV1[]];
  fixtureInput?: BindingJsonObject;
  initialVariables?: ParameterTypes;
  datasetBindings?: DatasetBindings;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetBindings".
 */
export interface DatasetBindings {
  [k: string]: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CatalogElementV1".
 */
export interface CatalogElementV1 {
  key: Key;
  locator: LocatorV1;
  scope?: Key;
  recordKey?: SafeString;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ElementCatalogV1".
 */
export interface ElementCatalogV1 {
  schemaVersion: "1.0";
  /**
   * @minItems 1
   */
  elements: [CatalogElementV1, ...CatalogElementV1[]];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AssertionTemplateV1".
 */
export interface AssertionTemplateV1 {
  schemaVersion: "1.0";
  parameters?: ParameterTypes;
  /**
   * @minItems 1
   */
  assertions: [AssertionV1, ...AssertionV1[]];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DataRowV1".
 */
export interface DataRowV1 {
  key: Key;
  values: JsonObject;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetV1".
 */
export interface DatasetV1 {
  schemaVersion: "1.0";
  columns: ParameterTypes;
  /**
   * @minItems 1
   */
  rows: [DataRowV1, ...DataRowV1[]];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DataFieldV2".
 */
export interface DataFieldV2 {
  type: "string" | "number" | "integer" | "boolean" | "object" | "array";
  required: boolean;
  nullable: boolean;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetFieldsV2".
 */
export interface DatasetFieldsV2 {
  [k: string]: DataFieldV2;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "TreeDataRowV2".
 */
export interface TreeDataRowV2 {
  key: Key;
  values: JsonObject;
  parentKey: Key | null;
  order: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetHttpMapping".
 */
export interface DatasetHttpMapping {
  rows: string;
  key: string;
  values: {
    [k: string]: string;
  };
  parentKey?: string;
  order?: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetHttpSource".
 */
export interface DatasetHttpSource {
  kind: "HTTP";
  connectionRef: Id | null;
  environmentVersionId: Id | null;
  method: "GET" | "POST";
  path: string;
  /**
   * @maxItems 64
   */
  query: {
    name: string;
    value:
      | string
      | {
          parameter: Key;
        };
  }[];
  headers: {
    [k: string]: string;
  };
  parameters: {
    [k: string]: ValueType;
  };
  body:
    | {
        json: JsonValue;
      }
    | null
    | {
        parameter: Key;
      }
    | {
        raw:
          | string
          | {
              parameter: Key;
            };
      }
    | {
        /**
         * @maxItems 64
         */
        form: {
          name: string;
          value:
            | string
            | {
                parameter: Key;
              };
        }[];
      };
  auth: DatasetHttpAuth;
  mapping: DatasetHttpMapping;
  pagination?: {
    kind: "PAGE" | "CURSOR";
    parameter: Key;
    next: string;
    maxPages?: number;
  };
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "FlowV1".
 */
export interface FlowV1 {
  schemaVersion: "1.0";
  parameters?: ParameterTypes;
  /**
   * @minItems 1
   * @maxItems 500
   */
  steps: [StepV1, ...StepV1[]];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "FixtureEndpointV1".
 */
export interface FixtureEndpointV1 {
  method: "POST" | "DELETE";
  /**
   * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
   * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
   * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
   *
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "Path".
   */
  path: SafeString & Path;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "FixtureV1".
 */
export interface FixtureV1 {
  schemaVersion: "1.0";
  prepare: {
    method: "POST";
    /**
     * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
     * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
     * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
     *
     * This interface was referenced by `ContractDefinitions`'s JSON-Schema
     * via the `definition` "Path".
     */
    path: SafeString & Path;
  };
  query: {
    method: "GET";
    /**
     * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
     * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
     * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
     *
     * This interface was referenced by `ContractDefinitions`'s JSON-Schema
     * via the `definition` "Path".
     */
    path: SafeString & Path;
  };
  cleanup: FixtureEndpointV1;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  ttlSeconds: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "SuiteV1".
 */
export interface SuiteV1 {
  schemaVersion: "1.0";
  /**
   * @minItems 1
   */
  cases: [
    {
      versionId: Id;
      datasetVersionId?: Id;
      /**
       * @minItems 1
       */
      roleKeys?: [Key, ...Key[]];
      /**
       * @minItems 1
       */
      browsers?: [Browser, ...Browser[]];
    },
    ...{
      versionId: Id;
      datasetVersionId?: Id;
      /**
       * @minItems 1
       */
      roleKeys?: [Key, ...Key[]];
      /**
       * @minItems 1
       */
      browsers?: [Browser, ...Browser[]];
    }[]
  ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EnvironmentRoleV1".
 */
export interface EnvironmentRoleV1 {
  roleKey: Key;
  authAdapterVersionId: Id;
  secretRef: Key;
  secretVersionId: Id;
  /**
   * @minItems 0
   */
  allowedIdentityIds?: string[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EnvironmentV1".
 */
export interface EnvironmentV1 {
  schemaVersion: "1.0";
  baseURL: HttpUrl;
  apiBaseURL: HttpUrl;
  fixtureBaseURL?: HttpUrl;
  /**
   * @minItems 1
   */
  allowedOrigins: [HttpUrl, ...HttpUrl[]];
  locale: string;
  timezone: string;
  /**
   * @minItems 1
   */
  roles: [EnvironmentRoleV1, ...EnvironmentRoleV1[]];
  buildSha?: string;
  fixtureIdentity?: FixtureIdentityV1;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "FixtureIdentityV1".
 */
export interface FixtureIdentityV1 {
  authAdapterVersionId: Id;
  secretRef: Key;
  secretVersionId: Id;
  /**
   * @minItems 0
   */
  allowedIdentityIds?: string[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ValidationTargetV1".
 */
export interface ValidationTargetV1 {
  resourceId: Id;
  versionId: Id;
  revision: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AuthAdapterVersionV1".
 */
export interface AuthAdapterVersionV1 {
  workspaceId: Id;
  versionId: Id;
  contentHash: Sha256;
  configuration: AuthAdapterConfigV1;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BrowserLoginConfigV1".
 */
export interface BrowserLoginConfigV1 {
  kind: "BROWSER_SSO";
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginPath".
   */
  entryPath: (SafeString & Path) & BrowserLoginPath;
  idpOrigin: BrowserLoginOrigin;
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginPath".
   */
  idpLoginPath: (SafeString & Path) & BrowserLoginPath;
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginPath".
   */
  idpSubmitPath: (SafeString & Path) & BrowserLoginPath;
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginPath".
   */
  callbackPath: (SafeString & Path) & BrowserLoginPath;
  /**
   * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
   * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
   * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
   *
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "Path".
   */
  identityPath: SafeString & Path;
  identityPointer: Pointer;
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginLabel".
   */
  usernameLabel?: SafeString & BrowserLoginLabel;
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginLabel".
   */
  passwordLabel?: SafeString & BrowserLoginLabel;
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginLabel".
   */
  submitName?: SafeString & BrowserLoginLabel;
  submitMode?: "FORM" | "SCRIPT";
  usernameLocator?: BrowserLoginInputLocator;
  passwordLocator?: BrowserLoginInputLocator;
  submitLocator?: BrowserLoginSubmitLocator;
  /**
   * @minItems 1
   * @maxItems 8
   */
  challengeLocators?:
    | [BrowserLoginInputLocator]
    | [BrowserLoginInputLocator, BrowserLoginInputLocator]
    | [BrowserLoginInputLocator, BrowserLoginInputLocator, BrowserLoginInputLocator]
    | [BrowserLoginInputLocator, BrowserLoginInputLocator, BrowserLoginInputLocator, BrowserLoginInputLocator]
    | [
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator
      ]
    | [
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator
      ]
    | [
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator
      ]
    | [
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator,
        BrowserLoginInputLocator
      ];
  callbackOrigin?: BrowserLoginOrigin;
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginPath".
   */
  landingPath?: (SafeString & Path) & BrowserLoginPath;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BrowserLoginInputLocator".
 */
export interface BrowserLoginInputLocator {
  by: "id" | "placeholder" | "label";
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginLabel".
   */
  value: SafeString & BrowserLoginLabel;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BrowserLoginSubmitLocator".
 */
export interface BrowserLoginSubmitLocator {
  by: "id" | "text" | "button";
  /**
   * This interface was referenced by `ContractDefinitions`'s JSON-Schema
   * via the `definition` "BrowserLoginLabel".
   */
  value: SafeString & BrowserLoginLabel;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ExecutionSnapshotV1".
 */
export interface ExecutionSnapshotV1 {
  schemaVersion: "1.0";
  workspaceId: Id;
  runId: Id;
  caseExecutionId: Id;
  assetSourceHash: Sha256;
  environmentVersionId: Id;
  environment: EnvironmentV1;
  roleKey: Key;
  browser: Browser;
  dataRow?: DataRowV1;
  variables: JsonObject;
  /**
   * @minItems 0
   */
  secretVersions: {
    secretRef: Key;
    versionId: Id;
  }[];
  namespace: Key;
  attemptNo: number;
  caseVersionId: Id;
  /**
   * @maxItems 100
   */
  authAdapters?: AuthAdapterVersionV1[];
  datasetVersionId?: Id;
  suiteEntryIndex?: number;
  datasetBindings?: DatasetBindings;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CaseEntrypointV1".
 */
export interface CaseEntrypointV1 {
  caseVersionId: Id;
  path: FilePath;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ClaimRequest".
 */
export interface ClaimRequest {
  runnerId: Id;
  clientRequestId: Id;
  availableSlots: number;
  capabilities: RuntimeCapabilitiesV1;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ClaimDTO".
 */
export interface ClaimDTO {
  jobId: Id;
  jobKind: "TEST" | "VALIDATE" | "CLEANUP";
  attemptId: Id;
  leaseToken: string;
  fencingToken: number;
  expiresAt: Timestamp;
  snapshotUrl: HttpUrl;
  snapshotSha256: Sha256;
  serverTime: Timestamp;
  leaseDurationMs: number;
  activationRequired: true;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "TestJobManifestV1".
 */
export interface TestJobManifestV1 {
  schemaVersion: "1.0";
  workspaceId: Id;
  jobId: Id;
  snapshotSha256: Sha256;
  engineVersion: Version;
  kind: "TEST";
  caseExecutionId: Id;
  compiledBundleSha256: Sha256;
  executionSnapshotSha256: Sha256;
  caseVersionId: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ValidateJobManifestV1".
 */
export interface ValidateJobManifestV1 {
  schemaVersion: "1.0";
  workspaceId: Id;
  jobId: Id;
  snapshotSha256: Sha256;
  engineVersion: Version;
  kind: "VALIDATE";
  resourceId: Id;
  revision: number;
  sourceHash: Sha256;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CleanupJobManifestV1".
 */
export interface CleanupJobManifestV1 {
  schemaVersion: "1.0";
  workspaceId: Id;
  jobId: Id;
  snapshotSha256: Sha256;
  engineVersion: Version;
  kind: "CLEANUP";
  maintenanceId: Id;
  fixtureVersionId: Id;
  namespace: Key;
  cleanupRef: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "StepFinishedPayloadV1".
 */
export interface StepFinishedPayloadV1 {
  status: "PASSED" | "FAILED" | "ERROR" | "SKIPPED" | "CANCELLED";
  durationMs: DurationMs;
  errorCode?: Key;
  message?: DiagnosticText;
  blockedByStepId?: Key;
  blockedByAssertionId?: Key;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AssertionResultPayloadV1".
 */
export interface AssertionResultPayloadV1 {
  sample?: HttpDatasetSample;
  status: "PASSED" | "FAILED" | "WARN" | "SKIPPED" | "ERROR";
  severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
  expectedSource: string;
  expected: JsonValue;
  actual: ActualValueV1;
  durationMs: DurationMs;
  errorCode?: Key;
  blockedByStepId?: Key;
  blockedByAssertionId?: Key;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "HttpDatasetSample".
 */
export interface HttpDatasetSample {
  sourceVersionId: Id;
  fetchedAt: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ObserverResultPayloadV1".
 */
export interface ObserverResultPayloadV1 {
  observerId: Key;
  matchedCount: number;
  windowMode: "FIXED" | "UNTIL_ACTION_SETTLED";
  durationMs: DurationMs;
  ambiguous: boolean;
  requests: {
    requestId: string;
    method: HttpMethod;
    /**
     * Origin-relative literal path: starts with exactly one slash; no backslash or C0/DEL controls. After DSL
     * substitution the SDK must recheck the path and WHATWG-resolved origin against the frozen authorized
     * base/allowedOrigins before any request/navigation, and enforce policy on redirects.
     *
     * This interface was referenced by `ContractDefinitions`'s JSON-Schema
     * via the `definition` "Path".
     */
    path: SafeString & Path;
    status?: number;
  }[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceFileEntryV1".
 */
export interface EvidenceFileEntryV1 {
  path: FilePath;
  sha256: Sha256;
  sizeBytes: number;
  sensitivity: ArtifactSensitivity;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BrowserLoginResultV1".
 */
export interface BrowserLoginResultV1 {
  stage: "ENTRY" | "IDP" | "CALLBACK" | "IDENTITY";
  outcome: "PASSED" | "FAILED" | "CANCELLED";
  durationMs: number;
  errorCode?: ProtectedExecutionErrorCode;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BundleManifestV1".
 */
export interface BundleManifestV1 {
  schemaVersion: "1.0";
  bundleId: Id;
  workspaceId: Id;
  issuerId: Key;
  keyId: Key;
  createdAt: Timestamp;
  expiresAt: Timestamp;
  sourceHash: Sha256;
  snapshotSha256: Sha256;
  engineVersion: Version;
  validationStatus: "VALIDATED" | "UNVALIDATED_DEBUG";
  /**
   * @minItems 1
   * @maxItems 4094
   */
  files: [FileEntry, ...FileEntry[]];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "OfflineAttemptV1".
 */
export interface OfflineAttemptV1 {
  attemptId: Id;
  caseVersionId: Id;
  attemptNo: number;
  outcome: AttemptOutcome;
  cleanupStatus: CleanupStatus;
  lastSequence: number;
  /**
   * @minItems 0
   * @maxItems 10000
   */
  events: ExecutionEventV1[];
  /**
   * @minItems 0
   * @maxItems 100
   */
  artifacts: OfflineArtifactV1[];
  execution?: ExecutionSnapshotV1;
  processStopped?: boolean;
  retrySafety?: "READ_ONLY_OBSERVED" | "WRITE_POSSIBLE" | "UNKNOWN";
  sourceKind?: "PUBLISHED" | "DRAFT_DEBUG";
  variantKey?: Sha256;
  failureCode?: string;
  /**
   * @maxItems 100
   */
  diagnostics?: {
    code: string;
    path: string;
    pathStatus: "EXACT" | "REDACTED";
    message: string;
  }[];
  processStopScope?: ProcessStopScope;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "OfflineArtifactV1".
 */
export interface OfflineArtifactV1 {
  path: FilePath;
  sha256: Sha256;
  sizeBytes: number;
  sensitivity: ArtifactSensitivity;
  kind?: "TRACE" | "DOWNLOAD" | "LOG" | "SOURCE" | "MANIFEST" | "HTML" | "JUNIT" | "SCREENSHOT";
  artifactId?: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "OfflineResultV1".
 */
export interface OfflineResultV1 {
  schemaVersion: "1.0";
  workspaceId: Id;
  bundleId: Id;
  localRunId: Id;
  deviceId: Id;
  source: "OFFLINE_IMPORT";
  trustStatus: TrustStatus;
  dirty: boolean;
  revocationStatus: "CURRENT" | "UNKNOWN" | "REVOKED";
  manifestSha256: Sha256;
  startedAt: Timestamp;
  finishedAt: Timestamp;
  outcome: Outcome;
  actualEnvironment: EnvironmentV1;
  /**
   * @minItems 1
   * @maxItems 2000
   */
  attempts: [OfflineAttemptV1, ...OfflineAttemptV1[]];
  executionChoices?: OfflineExecutionChoicesV1;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "OfflineExecutionChoicesV1".
 */
export interface OfflineExecutionChoicesV1 {
  /**
   * @minItems 1
   * @maxItems 3
   */
  browsers: [Browser] | [Browser, Browser] | [Browser, Browser, Browser];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ValidationIssue".
 */
export interface ValidationIssue {
  path: string;
  code: "SCHEMA_VIOLATION" | "INVALID_JSON";
  message: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "HeartbeatRequest".
 */
export interface HeartbeatRequest {
  leaseToken: string;
  fencingToken: number;
  progress: {
    phase: "LEASED" | "PREPARING" | "RUNNING" | "CLEANING" | "FINALIZING";
    stepId?: Key;
    completedSteps?: number;
  };
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "HeartbeatDTO".
 */
export interface HeartbeatDTO {
  leaseExpiresAt: Timestamp;
  cancelRequested: boolean;
  /**
   * Cooperative page cleanup is authorized for this active, explicitly cancelled test within its existing lease.
   */
  pageCleanupAllowed?: boolean;
  serverTime: Timestamp;
  leaseDurationMs: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EventBatchRequest".
 */
export interface EventBatchRequest {
  leaseToken: string;
  fencingToken: number;
  /**
   * @minItems 1
   */
  events: [ExecutionEventV1, ...ExecutionEventV1[]];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EventBatchDTO".
 */
export interface EventBatchDTO {
  acceptedThrough: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "FinishRequest".
 */
export interface FinishRequest {
  leaseToken: string;
  fencingToken: number;
  kind: "TEST" | "VALIDATE" | "CLEANUP";
  outcome: AttemptOutcome;
  manifestSha256: Sha256;
  lastSequence: number;
  cleanupStatus: CleanupStatus;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "FinishDTO".
 */
export interface FinishDTO {
  attemptId: Id;
  accepted: true;
  outcome: AttemptOutcome;
  manifestSha256: Sha256;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RuntimeDTO".
 */
export interface RuntimeDTO {
  headless?: boolean | null;
  id: Id;
  ownerId: Id;
  name: string;
  location: "MANAGED_CLOUD" | "CONNECTED_LOCAL";
  trustStatus: TrustStatus;
  status: "PENDING" | "ONLINE" | "OFFLINE" | "REVOKED";
  capabilities: RuntimeCapabilitiesV1;
  lastSeenAt?: Timestamp;
  workspaceId: Id;
  ownerType: "USER" | "SERVICE_ACCOUNT";
  capabilitiesSource: "DEVICE_REPORTED";
  sharedWithWorkspace: boolean;
  sharedWithUserIds: Id[];
  allowCredentialDelivery: boolean;
  canManage: boolean;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EnrollmentDTO".
 */
export interface EnrollmentDTO {
  id: Id;
  deviceCode: string;
  userCode: string;
  verificationUrl: HttpUrl;
  expiresAt: Timestamp;
  intervalSeconds: 5;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EnrollmentPreview".
 */
export interface EnrollmentPreview {
  id: Id;
  name: string;
  capabilities: RuntimeCapabilitiesV1;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DeviceCredentialsDTO".
 */
export interface DeviceCredentialsDTO {
  runnerId: Id;
  deviceToken: string;
  expiresAt: Timestamp;
  issuerId?: Key;
  trustedKeys?: {
    keyId: Key;
    algorithm: "Ed25519";
    publicKey: string;
    fingerprint: Sha256;
  }[];
  workspaceId: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "LeaseProofRequest".
 */
export interface LeaseProofRequest {
  leaseToken: string;
  fencingToken: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ExpectedPlansV1".
 */
export interface ExpectedPlansV1 {
  schemaVersion: "1.0";
  /**
   * @maxItems 1000
   */
  cases: {
    caseVersionId: Id;
    persistenceCheckpointStepId?: Key;
    /**
     * @maxItems 500
     */
    steps: {
      id: Key;
      order: number;
      phase?: "PREPARE" | "CLEANUP_SUCCESS" | "CLEANUP_FAILURE" | "CLEANUP_CANCELLED";
      parentId?: Key;
      failurePolicy: "STOP" | "CONTINUE" | "BLOCK";
      /**
       * @maxItems 5000
       */
      assertions: {
        id: Key;
        severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
        datasetExpected?: true;
        stage: "BEFORE" | "RESPONSE" | "AFTER" | "FINALIZE";
      }[];
      /**
       * @maxItems 1000
       */
      observers: Key[];
    }[];
    /**
     * @minItems 1
     */
    requiredEvidenceKinds: ["TRACE" | "SCREENSHOT", ...("TRACE" | "SCREENSHOT")[]];
    /**
     * Compiler-derived known write potential. Missing legacy metadata is UNKNOWN for retry safety.
     */
    hasPotentialWrites?: boolean;
  }[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ApprovedEngineInventoryV1".
 */
export interface ApprovedEngineInventoryV1 {
  schemaVersion: "1.0";
  /**
   * @maxItems 100
   */
  engines: {
    engineVersion: Version;
    compilerVersion: Version;
    runnerSdkVersion: Version;
    /**
     * @maxItems 1000
     */
    files: FileEntry[];
    compilerConnectedDatasets?: "2.0";
    runnerSdkHttpDatasets?: "1.0";
    compilerHttpDatasets?: "1.0";
    runnerSdkConnectedDatasets?: "2.0";
    /**
     * @maxItems 1000
     */
    dependencies: DependencyVersion[];
  }[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "TestCompletionManifestV1".
 */
export interface TestCompletionManifestV1 {
  schemaVersion: "1.0";
  attemptId: Id;
  jobManifestSha256: Sha256;
  businessOutcome: AttemptOutcome;
  cleanupStatus: CleanupStatus;
  /**
   * @maxItems 1000
   */
  evidence: EvidenceFileEntryV1[];
  /**
   * @maxItems 1000
   */
  requiredEvidence: Sha256[];
  processStopped: true;
  kind: "TEST";
  caseVersionId: Id;
  expectedPlansSha256: Sha256;
  /**
   * Actual business request observation through Context closure. Missing means UNKNOWN; not sufficient without approved
   * expected metadata.
   */
  retrySafety?: "READ_ONLY_OBSERVED" | "WRITE_POSSIBLE" | "UNKNOWN";
  processStopScope?: ProcessStopScope;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ValidateSuccessCompletionManifestV1".
 */
export interface ValidateSuccessCompletionManifestV1 {
  schemaVersion: "1.0";
  attemptId: Id;
  jobManifestSha256: Sha256;
  businessOutcome: "PASSED";
  cleanupStatus: CleanupStatus;
  /**
   * @maxItems 1000
   */
  evidence: EvidenceFileEntryV1[];
  /**
   * @maxItems 1000
   */
  requiredEvidence: Sha256[];
  processStopped: true;
  kind: "VALIDATE";
  compiledBundleSha256: Sha256;
  engineInventorySha256: Sha256;
  processStopScope?: ProcessStopScope;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ValidateFailureCompletionManifestV1".
 */
export interface ValidateFailureCompletionManifestV1 {
  schemaVersion: "1.0";
  attemptId: Id;
  jobManifestSha256: Sha256;
  businessOutcome: "ERROR";
  cleanupStatus: CleanupStatus;
  /**
   * @minItems 1
   * @maxItems 1000
   */
  evidence: [EvidenceFileEntryV1, ...EvidenceFileEntryV1[]];
  /**
   * @minItems 1
   * @maxItems 1000
   */
  requiredEvidence: [Sha256, ...Sha256[]];
  processStopped: true;
  kind: "VALIDATE";
  engineInventorySha256: Sha256;
  failureCode: string;
  /**
   * @maxItems 100
   */
  diagnostics?: CompilerDiagnosticV1[];
  processStopScope?: ProcessStopScope;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CompilerDiagnosticV1".
 */
export interface CompilerDiagnosticV1 {
  code: string;
  path: string;
  pathStatus: "EXACT" | "REDACTED";
  message: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CleanupCompletionManifestV1".
 */
export interface CleanupCompletionManifestV1 {
  schemaVersion: "1.0";
  attemptId: Id;
  jobManifestSha256: Sha256;
  businessOutcome: AttemptOutcome;
  cleanupStatus: CleanupStatus;
  /**
   * @maxItems 1000
   */
  evidence: EvidenceFileEntryV1[];
  /**
   * @maxItems 1000
   */
  requiredEvidence: Sha256[];
  processStopped: true;
  kind: "CLEANUP";
  fixtureVersionId: Id;
  namespace: Key;
  processStopScope?: ProcessStopScope;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ReportDisplayV1".
 */
export interface ReportDisplayV1 {
  schemaVersion: "1.0";
  /**
   * @maxItems 1000
   */
  cases: {
    caseVersionId: Id;
    caseKey: Key;
    title: string;
    /**
     * @maxItems 500
     */
    steps: {
      id: Key;
      sourceId: Key;
      sourcePath: string;
      action: string;
      order: number;
      phase?: "PREPARE" | "CLEANUP_SUCCESS" | "CLEANUP_FAILURE" | "CLEANUP_CANCELLED";
      parentId?: Key;
      /**
       * @maxItems 5000
       */
      assertions: {
        id: Key;
        sourceId: Key;
        sourcePath: string;
        type: string;
        operator?: string;
        expectedSource: string;
        severity: "BLOCK" | "CONTINUE_FAIL" | "WARN";
      }[];
      /**
       * @maxItems 1000
       */
      observers: {
        id: Key;
        kind: string;
        method?: string;
        path?: string;
      }[];
    }[];
  }[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatasetSummary".
 */
export interface DatasetSummary {
  format: "STATIC_TABLE" | "STATIC_TREE" | "HTTP_TABLE" | "HTTP_TREE";
  fieldCount: number;
  entryCount?: number;
  referenceCount: number;
  latestVersionNo?: number;
  lastModifiedBy: {
    id: Id;
    displayName: string;
  };
  lastSavedAt: Timestamp;
  hasUnpublishedChanges: boolean;
}
/**
 * Current draft lifetime and top-level schema property counts. References count distinct consuming resources across
 * published versions in this workspace.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "FixtureSummary".
 */
export interface FixtureSummary {
  ttlSeconds: number;
  inputParameterCount: number;
  outputParameterCount: number;
  referenceCount: number;
  latestVersionNo?: number;
  hasUnpublishedChanges: boolean;
  lastSavedAt: Timestamp;
  lastModifiedBy: {
    id: Id;
    displayName: string;
  };
}
/**
 * Counts and distinct types and severities in the current draft. References count distinct consuming resources across
 * published versions in this workspace.
 *
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AssertionSummary".
 */
export interface AssertionSummary {
  assertionCount: number;
  parameterCount: number;
  /**
   * @minItems 1
   */
  assertionTypes: [
    (
      | "ui"
      | "url"
      | "request"
      | "httpStatus"
      | "requestField"
      | "responseField"
      | "responseSchema"
      | "eventually"
      | "duration"
      | "requestCount"
      | "template"
    ),
    ...(
      | "ui"
      | "url"
      | "request"
      | "httpStatus"
      | "requestField"
      | "responseField"
      | "responseSchema"
      | "eventually"
      | "duration"
      | "requestCount"
      | "template"
    )[]
  ];
  /**
   * @minItems 1
   */
  severities: ["BLOCK" | "CONTINUE_FAIL" | "WARN", ...("BLOCK" | "CONTINUE_FAIL" | "WARN")[]];
  referenceCount: number;
  latestVersionNo?: number;
  hasUnpublishedChanges: boolean;
  lastSavedAt: Timestamp;
  lastModifiedBy: {
    id: Id;
    displayName: string;
  };
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ElementCatalogSummary".
 */
export interface ElementCatalogSummary {
  elementCount: number;
  /**
   * Distinct dependent resources across all published versions in the same workspace, matching the dependents query.
   */
  referenceCount: number;
  lastSavedAt: Timestamp;
  lastModifiedBy: {
    id: Id;
    displayName: string;
  };
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CaseSummary".
 */
export interface CaseSummary {
  draftStepCount: number;
  draftUpdatedAt: Timestamp;
  hasUnpublishedChanges: boolean;
  latestPublishedVersion?: {
    versionNo: number;
    publishedAt: Timestamp;
    stepCount: number;
  };
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "SuiteSummary".
 */
export interface SuiteSummary {
  draftCaseCount: number;
  draftUpdatedAt: Timestamp;
  hasUnpublishedChanges: boolean;
  latestPublishedVersion?: {
    versionNo: number;
    publishedAt: Timestamp;
    caseCount: number;
  };
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ResourceDTO".
 */
export interface ResourceDTO {
  id: Id;
  workspaceId: Id;
  kind: ResourceKind;
  key: string;
  name: string;
  status: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  latestVersionId?: Id;
  datasetSummary?: DatasetSummary;
  catalogSummary?: ElementCatalogSummary;
  fixtureSummary?: FixtureSummary;
  assertionSummary?: AssertionSummary;
  caseSummary?: CaseSummary;
  suiteSummary?: SuiteSummary;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ResourceVersionDTO".
 */
export interface ResourceVersionDTO {
  id: Id;
  resourceId: Id;
  workspaceId: Id;
  versionNo: number;
  schemaVersion: "1.0";
  sha256: Sha256;
  content: ResourceDocumentV1;
  publishedAt: Timestamp;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "IssuerKeyV1".
 */
export interface IssuerKeyV1 {
  keyId: Key;
  algorithm: "Ed25519";
  publicKey: string;
  fingerprint: Sha256;
  revoked: boolean;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "IssuerTrustV1".
 */
export interface IssuerTrustV1 {
  issuerId: Key;
  revision: number;
  /**
   * @minItems 1
   * @maxItems 100
   */
  keys: [IssuerKeyV1, ...IssuerKeyV1[]];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "BundleResourcesV1".
 */
export interface BundleResourcesV1 {
  /**
   * @maxItems 1000
   */
  resources: ResourceDTO[];
  /**
   * @maxItems 1000
   */
  versions: ResourceVersionDTO[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ConnectedDatasetV2".
 */
export interface ConnectedDatasetV2 {
  kind: "DATASET";
  resourceId: Id;
  versionId: Id;
  sha256: Sha256;
  schema:
    | {
        schemaVersion: "1.0";
        columns: ParameterTypes;
      }
    | {
        schemaVersion: "2.0";
        shape: "TABLE" | "TREE";
        fields: DatasetFieldsV2;
      };
  contentSha256: Sha256;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ConnectedExecutionSnapshotV2".
 */
export interface ConnectedExecutionSnapshotV2 {
  schemaVersion: "2.0";
  workspaceId: Id;
  runId: Id;
  caseExecutionId: Id;
  assetSourceHash: Sha256;
  environmentVersionId: Id;
  environment: EnvironmentV1;
  roleKey: Key;
  browser: Browser;
  variables: JsonObject;
  /**
   * @minItems 0
   */
  secretVersions: {
    secretRef: Key;
    versionId: Id;
  }[];
  namespace: Key;
  attemptNo: number;
  caseVersionId: Id;
  /**
   * @maxItems 100
   */
  authAdapters?: AuthAdapterVersionV1[];
  datasetVersionId?: Id;
  suiteEntryIndex?: number;
  datasetBindings?: DatasetBindings;
  selectedRow?: {
    versionId: Id;
    rowKey: Key;
    rowSha256: Sha256;
  };
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "HttpDatasetSelection".
 */
export interface HttpDatasetSelection {
  versionId: Id;
  parameters: JsonObject;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "HttpDatasetResponse".
 */
export interface HttpDatasetResponse {
  sourceVersionId: Id;
  fetchedAt: Timestamp;
  /**
   * @maxItems 10000
   */
  rows: DataRowV2[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentSettingsWrite".
 */
export interface AgentSettingsWrite {
  defaultProviderId: Id | null;
  agentProviderId: Id | null;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentSettingsDTO".
 */
export interface AgentSettingsDTO {
  defaultProviderId: Id | null;
  agentProviderId: Id | null;
  resolvedProviderId: Id | null;
  providerStatus: "READY" | "UNCONFIGURED" | "UNAVAILABLE";
  /**
   * Whether the resolved conversation model is configured for image input.
   */
  supportsImages?: boolean;
  errorCode?: "AI_PROVIDER_NOT_FOUND" | "AI_PROVIDER_DISABLED" | "AI_ENDPOINT_FORBIDDEN";
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentSessionCreate".
 */
export interface AgentSessionCreate {
  title?: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentSessionRename".
 */
export interface AgentSessionRename {
  title: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentSessionDTO".
 */
export interface AgentSessionDTO {
  id: Id;
  workspaceId: Id;
  title: string;
  createdAt: Timestamp;
  archived: boolean;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ManualExecutionCreate".
 */
export interface ManualExecutionCreate {
  requestId: Id;
  assigneeId?: Id;
  title: string;
  documentId?: Id;
  caseVersionId?: Id;
  retestOfId?: Id;
  /**
   * @minItems 1
   * @maxItems 100
   */
  steps: [
    {
      instruction: string;
      expected: string;
    },
    ...{
      instruction: string;
      expected: string;
    }[]
  ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ManualStepWrite".
 */
export interface ManualStepWrite {
  revision: number;
  outcome: ManualStepOutcome;
  observation: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ManualExecutionComplete".
 */
export interface ManualExecutionComplete {
  revision: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "ManualExecutionDTO".
 */
export interface ManualExecutionDTO {
  id: Id;
  assigneeId: Id;
  assigneeName?: string;
  stepCount?: number;
  documentLabel?: string;
  caseVersionLabel?: string;
  title: string;
  createdAt: Timestamp;
  state: ManualExecutionState;
  revision: number;
  documentId?: Id;
  caseVersionId?: Id;
  retestOfId?: Id;
  /**
   * @minItems 1
   * @maxItems 100
   */
  steps?: [
    {
      number: number;
      instruction: string;
      expected: string;
      outcome?: ManualStepOutcome;
      observation?: string;
    },
    ...{
      number: number;
      instruction: string;
      expected: string;
      outcome?: ManualStepOutcome;
      observation?: string;
    }[]
  ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AttachmentChunk".
 */
export interface AttachmentChunk {
  purpose: "ASSISTANT" | "DEFECT" | "REQUIREMENT" | "STEP_FILE";
  sizeBytes: number;
  offset: number;
  dataBase64: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AttachmentChunkReceipt".
 */
export interface AttachmentChunkReceipt {
  uploadId: string;
  receivedBytes: number;
  complete: boolean;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DefectAttachmentDTO".
 */
export interface DefectAttachmentDTO {
  id: Id;
  name: string;
  sizeBytes: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "TestDefectUpdate".
 */
export interface TestDefectUpdate {
  revision: number;
  state?: TestDefectState;
  issueKey?: string;
  retestExecutionId?: Id;
  retestCaseExecutionId?: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "TestDefectDTO".
 */
export interface TestDefectDTO {
  id: Id;
  title: string;
  description: string;
  issueKey: string;
  state: TestDefectState;
  revision: number;
  createdAt: Timestamp;
  manualExecutionId?: Id;
  caseExecutionId?: Id;
  runId?: Id;
  retestExecutionId?: Id;
  retestCaseExecutionId?: Id;
  /**
   * @maxItems 10
   */
  attachments?:
    | []
    | [DefectAttachmentDTO]
    | [DefectAttachmentDTO, DefectAttachmentDTO]
    | [DefectAttachmentDTO, DefectAttachmentDTO, DefectAttachmentDTO]
    | [DefectAttachmentDTO, DefectAttachmentDTO, DefectAttachmentDTO, DefectAttachmentDTO]
    | [DefectAttachmentDTO, DefectAttachmentDTO, DefectAttachmentDTO, DefectAttachmentDTO, DefectAttachmentDTO]
    | [
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO
      ]
    | [
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO
      ]
    | [
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO
      ]
    | [
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO
      ]
    | [
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO,
        DefectAttachmentDTO
      ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementCaseLinkWrite".
 */
export interface RequirementCaseLinkWrite {
  caseVersionId: Id;
  location: RequirementLocation;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceRepository".
 */
export interface EvidenceRepository {
  url: string;
  ref: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceLogSource".
 */
export interface EvidenceLogSource {
  key: string;
  kind: "LOCAL" | "ELK";
  address: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceSourcesWrite".
 */
export interface EvidenceSourcesWrite {
  revision: number;
  sourceRepository: EvidenceRepository | null;
  knowledgeRepository: EvidenceRepository | null;
  logSourceKey: string | null;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceSourcesDTO".
 */
export interface EvidenceSourcesDTO {
  revision: number;
  sourceRepository: EvidenceRepository | null;
  knowledgeRepository: EvidenceRepository | null;
  logSource: EvidenceLogSource | null;
  /**
   * @maxItems 100
   */
  availableLogSources: EvidenceLogSource[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionLocalSettings".
 */
export interface EvidenceConnectionLocalSettings {
  /**
   * @minItems 1
   * @maxItems 16
   */
  paths:
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string, string, string]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionElkSettings".
 */
export interface EvidenceConnectionElkSettings {
  auth?: "NONE" | "API_KEY" | "BASIC";
  username?: string;
  url: string;
  /**
   * @minItems 1
   * @maxItems 16
   */
  indices:
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string, string, string]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionSshSettings".
 */
export interface EvidenceConnectionSshSettings {
  host: string;
  port: number;
  username: string;
  /**
   * @minItems 1
   * @maxItems 16
   */
  paths:
    | [string]
    | [string, string]
    | [string, string, string]
    | [string, string, string, string]
    | [string, string, string, string, string]
    | [string, string, string, string, string, string]
    | [string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string, string]
    | [string, string, string, string, string, string, string, string, string, string, string, string, string, string]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string
      ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionGitSettings".
 */
export interface EvidenceConnectionGitSettings {
  url: string;
  branch: string;
  role: "SOURCE" | "KNOWLEDGE";
  auth: "NONE" | "HTTPS_TOKEN" | "SSH_KEY";
  username?: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatabaseEvidenceVerify".
 */
export interface DatabaseEvidenceVerify {
  connectionId: Id;
  attemptId: Id;
  object: string;
  rule?: string;
  requestId: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatabaseEvidenceVerifyV2".
 */
export interface DatabaseEvidenceVerifyV2 {
  connectionId: Id;
  connectionRevision: number;
  attemptId: Id;
  object: string;
  rule?: string;
  requestId: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatabaseEvidencePlan".
 */
export interface DatabaseEvidencePlan {
  connectionName?: string;
  connectionId: Id;
  attemptId: Id;
  object: string;
  connectionRevision: number;
  rules: string[];
  allowExploration: boolean;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatabaseEvidenceSnapshot".
 */
export interface DatabaseEvidenceSnapshot {
  connectionName?: string;
  connectionId: Id;
  attemptId: Id;
  object: string;
  connectionRevision: number;
  runId: Id;
  snapshotId: Id;
  rule: string | null;
  outcome: "SUPPORTED" | "INCONSISTENT" | "UNVERIFIABLE" | "OBSERVATION";
  rows: {
    [k: string]: string | number | boolean | null;
  }[];
  truncated: boolean;
  observedAt?: string;
  createdAt: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DatabaseEvidencePage".
 */
export interface DatabaseEvidencePage {
  page: number;
  size: number;
  total: number;
  totalPages: number;
  items: DatabaseEvidenceSnapshot[];
  objectOptions?: string[];
  plans: DatabaseEvidencePlan[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceDatabaseObject".
 */
export interface EvidenceDatabaseObject {
  name: string;
  key: string;
  /**
   * @minItems 1
   * @maxItems 32
   */
  fields: [string, ...string[]];
  /**
   * @minItems 0
   * @maxItems 32
   */
  maskedFields?: string[];
  tenantField?: string;
  tenantValue?: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceDatabaseRule".
 */
export interface EvidenceDatabaseRule {
  name: string;
  object: string;
  field: string;
  expected: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionDatabaseSettings".
 */
export interface EvidenceConnectionDatabaseSettings {
  engine: "MYSQL" | "POSTGRESQL" | "ORACLE" | "MONGODB";
  host: string;
  port: number;
  database: string;
  username: string;
  environmentId: Id;
  /**
   * @minItems 1
   * @maxItems 16
   */
  objects:
    | [EvidenceDatabaseObject]
    | [EvidenceDatabaseObject, EvidenceDatabaseObject]
    | [EvidenceDatabaseObject, EvidenceDatabaseObject, EvidenceDatabaseObject]
    | [EvidenceDatabaseObject, EvidenceDatabaseObject, EvidenceDatabaseObject, EvidenceDatabaseObject]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ]
    | [
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject,
        EvidenceDatabaseObject
      ];
  /**
   * @minItems 0
   * @maxItems 32
   */
  rules: EvidenceDatabaseRule[];
  allowExploration: boolean;
  schema?: string;
  authDatabase?: string;
  replicaSet?: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionPageDTO".
 */
export interface EvidenceConnectionPageDTO {
  /**
   * @maxItems 100
   */
  items: EvidenceConnectionDTO[];
  total: number;
  page: number;
  size: number;
  totalPages: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "EvidenceConnectionCheckDTO".
 */
export interface EvidenceConnectionCheckDTO {
  status: "OK";
  commit?: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "SystemLogPageDTO".
 */
export interface SystemLogPageDTO {
  /**
   * The workspace has an enabled log connection or a selected installation-approved legacy log source.
   */
  sourceConfigured: boolean;
  /**
   * Distinct levels in the authorized run's retained logs before search or level filtering.
   */
  availableLevels?: string[];
  /**
   * @maxItems 100
   */
  items: {
    id: Id;
    eventAt: Timestamp;
    level: string;
    service: string;
    sourceName?: string;
    message: string;
  }[];
  total: number;
  page: number;
  size: number;
  totalPages: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "CollectSystemLogsRequest".
 */
export interface CollectSystemLogsRequest {}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "SystemLogCollectionDTO".
 */
export interface SystemLogCollectionDTO {
  matched: number;
  failedSources?: number;
  saved: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "DefectRepairContextDTO".
 */
export interface DefectRepairContextDTO {
  defectId: Id;
  runId: Id | null;
  sourceRepository: EvidenceRepository | null;
  knowledgeRepository: EvidenceRepository | null;
  logCount: number;
  /**
   * @maxItems 2
   */
  repositoryEvidence:
    | []
    | [
        {
          kind: "SOURCE" | "KNOWLEDGE";
          commit: string;
          path: "README.md";
          sha256: string;
          excerpt: string;
        }
      ]
    | [
        {
          kind: "SOURCE" | "KNOWLEDGE";
          commit: string;
          path: "README.md";
          sha256: string;
          excerpt: string;
        },
        {
          kind: "SOURCE" | "KNOWLEDGE";
          commit: string;
          path: "README.md";
          sha256: string;
          excerpt: string;
        }
      ];
  repositoryConfigured?: boolean;
  /**
   * @maxItems 7
   */
  suggestedActions:
    | []
    | [
        | "COMPARE_FAILED_STEP"
        | "INSPECT_CORRELATED_LOGS"
        | "COLLECT_SYSTEM_LOGS"
        | "CHECK_SOURCE_REF"
        | "CHECK_KNOWLEDGE_REF"
        | "VERIFY_DATABASE_STATE"
        | "VERIFY_WITH_RETEST"
      ]
    | [
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        )
      ]
    | [
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        )
      ]
    | [
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        )
      ]
    | [
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        )
      ]
    | [
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        )
      ]
    | [
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        ),
        (
          | "COMPARE_FAILED_STEP"
          | "INSPECT_CORRELATED_LOGS"
          | "COLLECT_SYSTEM_LOGS"
          | "CHECK_SOURCE_REF"
          | "CHECK_KNOWLEDGE_REF"
          | "VERIFY_DATABASE_STATE"
          | "VERIFY_WITH_RETEST"
        )
      ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "QualityDashboardDTO".
 */
export interface QualityDashboardDTO {
  period?: "ALL" | "12M" | "30D" | "7D" | "24H";
  startAt?: string;
  days: 7 | 30 | 90;
  startDay: string;
  asOf: string;
  runs: {
    total: number;
    finished: number;
    passed: number;
    failed: number;
    unstable: number;
  };
  manual: {
    total: number;
    passed: number;
    failed: number;
    blocked: number;
  };
  defects: {
    total: number;
    open: number;
    inProgress: number;
    readyForRetest: number;
    closed: number;
  };
  requirements: {
    total: number;
    linked: number;
  };
  /**
   * @minItems 7
   * @maxItems 90
   */
  trend: [
    {
      day: string;
      runs: number;
      passed: number;
      failed: number;
      unstable: number;
    },
    {
      day: string;
      runs: number;
      passed: number;
      failed: number;
      unstable: number;
    },
    {
      day: string;
      runs: number;
      passed: number;
      failed: number;
      unstable: number;
    },
    {
      day: string;
      runs: number;
      passed: number;
      failed: number;
      unstable: number;
    },
    {
      day: string;
      runs: number;
      passed: number;
      failed: number;
      unstable: number;
    },
    {
      day: string;
      runs: number;
      passed: number;
      failed: number;
      unstable: number;
    },
    {
      day: string;
      runs: number;
      passed: number;
      failed: number;
      unstable: number;
    },
    ...{
      day: string;
      runs: number;
      passed: number;
      failed: number;
      unstable: number;
    }[]
  ];
  periodTrend?: {
    at: string;
    day: string;
    runs: number;
    passed: number;
    failed: number;
    unstable: number;
  }[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementEvidenceLink".
 */
export interface RequirementEvidenceLink {
  id: Id;
  outcome: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementCaseLinkDTO".
 */
export interface RequirementCaseLinkDTO {
  id: Id;
  documentId: Id;
  caseVersionId: Id;
  caseName: string;
  automatedEvidence?: RequirementEvidenceLink;
  manualEvidence?: RequirementEvidenceLink;
  version: number;
  location: RequirementLocation;
  status: "LINKED" | "UNCHANGED" | "RETEST";
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementSource".
 */
export interface RequirementSource {
  lines?: {
    line: number;
    text: string;
  }[];
  worksheets?: {
    sheet: string;
    rows: {
      [k: string]: string;
    }[];
  }[];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementMarkdownUpdate".
 */
export interface RequirementMarkdownUpdate {
  expectedRevision: number;
  markdown: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementParsingRetry".
 */
export interface RequirementParsingRetry {}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "RequirementDocumentDTO".
 */
export interface RequirementDocumentDTO {
  parseStatus?: "PENDING" | "PARSED" | "FAILED";
  parseErrorCode?: string;
  markdown?: string;
  automaticMarkdown?: string;
  editedMarkdown?: string;
  editRevision?: number;
  documentId: Id;
  key: Key;
  title?: string;
  revision: number;
  sourceName: string;
  sourceFormat: "MARKDOWN" | "XLSX" | "DOCX" | "XMIND";
  sha256: Sha256;
  createdAt: Timestamp;
  importedBy?: {
    id: Id;
    displayName: string;
  };
  attachmentCount?: number;
  linkedCaseCount?: number;
  source?: RequirementSource;
  originalAvailable?: boolean;
  /**
   * @maxItems 10
   */
  originals?:
    | []
    | [
        {
          attachmentId: Id;
          name: string;
        }
      ]
    | [
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        }
      ]
    | [
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        }
      ]
    | [
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        }
      ]
    | [
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        }
      ]
    | [
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        }
      ]
    | [
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        }
      ]
    | [
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        }
      ]
    | [
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        }
      ]
    | [
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        },
        {
          attachmentId: Id;
          name: string;
        }
      ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentAttachmentDTO".
 */
export interface AgentAttachmentDTO {
  name: string;
  mediaType: AgentAttachmentMediaType;
  sizeBytes: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentAttachmentDetailsDTO".
 */
export interface AgentAttachmentDetailsDTO {
  attachmentId?: Id;
  name: string;
  mediaType:
    | AgentAttachmentMediaType
    | (
        | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        | "application/x-xmind"
      );
  sizeBytes: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentTask".
 */
export interface AgentTask {
  id: Id;
  runId: Id;
  state: "QUEUED" | "FOLLOWING" | "COMPLETED" | "STOPPED" | "FAILED" | "ANALYZING";
  mode: "MANUAL" | "AUTO";
  outcome?: string;
  errorCode?: string;
  analysis?: {
    basis: string;
    /**
     * @maxItems 30
     */
    suggestions: string[];
  };
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentTaskCreate".
 */
export interface AgentTaskCreate {
  requestId: Id;
  runId: Id;
  analyze?: boolean;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentTaskCollection".
 */
export interface AgentTaskCollection {
  /**
   * @maxItems 100
   */
  items: AgentTask[];
  page: number;
  size: number;
  total: number;
  totalPages: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentValidateResourceProposal".
 */
export interface AgentValidateResourceProposal {
  type: "VALIDATE_RESOURCE";
  resourceId: Id;
  revision: number;
  sourceHash: Sha256;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentPublishResourceProposal".
 */
export interface AgentPublishResourceProposal {
  type: "PUBLISH_RESOURCE";
  resourceId: Id;
  revision: number;
  sourceHash: Sha256;
  validationJobId: Id;
  validationReceiptId: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentValidateResourceReceipt".
 */
export interface AgentValidateResourceReceipt {
  type: "VALIDATE_RESOURCE";
  resourceId: Id;
  revision: number;
  sourceHash: Sha256;
  validationJobId: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentPublishResourceReceipt".
 */
export interface AgentPublishResourceReceipt {
  type: "PUBLISH_RESOURCE";
  resourceId: Id;
  revision: number;
  sourceHash: Sha256;
  validationJobId: Id;
  validationReceiptId: Id;
  versionId: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentWorkspaceForm".
 */
export interface AgentWorkspaceForm {
  type: "OPEN_WORKSPACE_FORM";
  workspaceId: Id;
  capability: AgentWorkspaceCapability;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentWorkspaceFormReceipt".
 */
export interface AgentWorkspaceFormReceipt {
  id: Id;
  action: string;
  capability: AgentWorkspaceCapability;
  targetId: Id;
  revision?: number;
  createdAt: string;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentResourceBatchProposal".
 */
export interface AgentResourceBatchProposal {
  type: "SAVE_RESOURCE_DRAFTS";
  /**
   * @minItems 2
   * @maxItems 5
   */
  items:
    | [AgentResourceDraftProposal, AgentResourceDraftProposal]
    | [AgentResourceDraftProposal, AgentResourceDraftProposal, AgentResourceDraftProposal]
    | [AgentResourceDraftProposal, AgentResourceDraftProposal, AgentResourceDraftProposal, AgentResourceDraftProposal]
    | [
        AgentResourceDraftProposal,
        AgentResourceDraftProposal,
        AgentResourceDraftProposal,
        AgentResourceDraftProposal,
        AgentResourceDraftProposal
      ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentResourceDraftProposal".
 */
export interface AgentResourceDraftProposal {
  type: "SAVE_RESOURCE_DRAFT";
  resource: {
    kind: AgentConfigurableResourceKind;
    key: Key;
    name: string;
    content: ResourceDocumentV1;
  };
  resourceId?: Id;
  revision?: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentResourceDraftReceipt".
 */
export interface AgentResourceDraftReceipt {
  type: "SAVE_RESOURCE_DRAFT";
  resourceId: Id;
  revision: number;
  kind: AgentConfigurableResourceKind;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentResourceBatchReceipt".
 */
export interface AgentResourceBatchReceipt {
  type: "SAVE_RESOURCE_DRAFTS";
  /**
   * @minItems 2
   * @maxItems 5
   */
  items:
    | [AgentResourceDraftReceipt, AgentResourceDraftReceipt]
    | [AgentResourceDraftReceipt, AgentResourceDraftReceipt, AgentResourceDraftReceipt]
    | [AgentResourceDraftReceipt, AgentResourceDraftReceipt, AgentResourceDraftReceipt, AgentResourceDraftReceipt]
    | [
        AgentResourceDraftReceipt,
        AgentResourceDraftReceipt,
        AgentResourceDraftReceipt,
        AgentResourceDraftReceipt,
        AgentResourceDraftReceipt
      ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentRouting".
 */
export interface AgentRouting {
  /**
   * @minItems 1
   * @maxItems 2
   */
  domains:
    | ["GENERAL" | "TEST_DESIGN" | "EXECUTION_REPORT" | "DEFECT_REPAIR"]
    | [
        "GENERAL" | "TEST_DESIGN" | "EXECUTION_REPORT" | "DEFECT_REPAIR",
        "GENERAL" | "TEST_DESIGN" | "EXECUTION_REPORT" | "DEFECT_REPAIR"
      ];
  domain?: AgentDomain;
  requirementDocumentId?: Id;
  runId?: Id;
  defectId?: Id;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentTurnSubmit".
 */
export interface AgentTurnSubmit {
  /**
   * @maxItems 8
   */
  skillVersionIds?:
    | []
    | [Id]
    | [Id, Id]
    | [Id, Id, Id]
    | [Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id];
  requestId: Id;
  expectedProposalId?: Id;
  requirementDocumentId?: Id;
  /**
   * Ordered originals selected from this exact requirement revision, read only for the submitted private turn.
   *
   * @minItems 0
   * @maxItems 10
   */
  requirementAttachmentIds?:
    | []
    | [Id]
    | [Id, Id]
    | [Id, Id, Id]
    | [Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id];
  domain?: AgentDomain;
  runId?: Id;
  defectId?: Id;
  text: string;
  /**
   * @minItems 1
   * @maxItems 10
   */
  attachments?:
    | [AgentAttachmentUpload]
    | [AgentAttachmentUpload, AgentAttachmentUpload]
    | [AgentAttachmentUpload, AgentAttachmentUpload, AgentAttachmentUpload]
    | [AgentAttachmentUpload, AgentAttachmentUpload, AgentAttachmentUpload, AgentAttachmentUpload]
    | [
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload
      ]
    | [
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload
      ]
    | [
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload
      ]
    | [
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload
      ]
    | [
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload
      ]
    | [
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload,
        AgentAttachmentUpload
      ];
  delegationMode?: AgentDelegationMode;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentPlanPreview".
 */
export interface AgentPlanPreview {
  name: string;
  suiteVersionId: Id;
  environmentVersionId: Id;
  /**
   * @minItems 1
   * @maxItems 3
   */
  browsers: [Browser] | [Browser, Browser] | [Browser, Browser, Browser];
  /**
   * @minItems 1
   * @maxItems 20
   */
  runtimeIds:
    | [Id]
    | [Id, Id]
    | [Id, Id, Id]
    | [Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id]
    | [Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id, Id];
  /**
   * @minItems 1
   * @maxItems 32
   */
  roleKeys: [string, ...string[]];
  overlapPolicy: "QUEUE" | "SKIP" | "REJECT";
  maxCaseRetries: number;
  revision?: number;
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentTurnDTO".
 */
export interface AgentTurnDTO {
  id: Id;
  text: string;
  routing?: AgentRouting;
  /**
   * @minItems 1
   * @maxItems 3
   */
  attachments?:
    | [AgentAttachmentDTO]
    | [AgentAttachmentDTO, AgentAttachmentDTO]
    | [AgentAttachmentDTO, AgentAttachmentDTO, AgentAttachmentDTO];
  /**
   * All attachment metadata when the legacy attachment list omits any entry.
   *
   * @minItems 1
   * @maxItems 10
   */
  attachmentDetails?:
    | [AgentAttachmentDetailsDTO]
    | [AgentAttachmentDetailsDTO, AgentAttachmentDetailsDTO]
    | [AgentAttachmentDetailsDTO, AgentAttachmentDetailsDTO, AgentAttachmentDetailsDTO]
    | [AgentAttachmentDetailsDTO, AgentAttachmentDetailsDTO, AgentAttachmentDetailsDTO, AgentAttachmentDetailsDTO]
    | [
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO
      ]
    | [
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO
      ]
    | [
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO
      ]
    | [
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO
      ]
    | [
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO
      ]
    | [
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO,
        AgentAttachmentDetailsDTO
      ];
  /**
   * The text is a display label for a turn submitted with files and no message.
   */
  attachmentOnly?: true;
  status: "RUNNING" | "COMPLETED" | "FAILED";
  createdAt: Timestamp;
  reply?: string;
  errorCode?: string;
  providerId?: Id;
  providerRevision?: number;
  relatedRunId?: Id;
  proposal?: AgentProposal;
  receipt?: AgentReceipt;
  thinking?: string;
  /**
   * @maxItems 40
   */
  steps?: AgentTurnStepDTO[];
  delegationMode?: AgentDelegationMode;
  workspaceForm?: AgentWorkspaceForm;
  /**
   * @maxItems 10
   */
  workspaceFormReceipts?:
    | []
    | [AgentWorkspaceFormReceipt]
    | [AgentWorkspaceFormReceipt, AgentWorkspaceFormReceipt]
    | [AgentWorkspaceFormReceipt, AgentWorkspaceFormReceipt, AgentWorkspaceFormReceipt]
    | [AgentWorkspaceFormReceipt, AgentWorkspaceFormReceipt, AgentWorkspaceFormReceipt, AgentWorkspaceFormReceipt]
    | [
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt
      ]
    | [
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt
      ]
    | [
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt
      ]
    | [
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt
      ]
    | [
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt
      ]
    | [
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt,
        AgentWorkspaceFormReceipt
      ];
}
/**
 * This interface was referenced by `ContractDefinitions`'s JSON-Schema
 * via the `definition` "AgentTurnStepDTO".
 */
export interface AgentTurnStepDTO {
  name: string;
  summary?: string;
  /**
   * Bounded catalog lookup details projected from authorized, redacted results.
   */
  configurationSearch?: {
    kind?: ResourceKind;
    matchCount: number;
    /**
     * @maxItems 3
     */
    matches:
      | []
      | [
          {
            kind: ResourceKind;
            name: string;
          }
        ]
      | [
          {
            kind: ResourceKind;
            name: string;
          },
          {
            kind: ResourceKind;
            name: string;
          }
        ]
      | [
          {
            kind: ResourceKind;
            name: string;
          },
          {
            kind: ResourceKind;
            name: string;
          },
          {
            kind: ResourceKind;
            name: string;
          }
        ];
  };
  /**
   * Counts from the authorized execution report read by this tool.
   */
  execution?: {
    caseCount: number;
    firstPassCount: number;
    retryPassCount: number;
    infrastructureErrorCount: number;
  };
  status: "SUCCEEDED" | "FAILED";
  errorCode?: string;
}

export type SnapshotV1 = AssetSnapshotV1;
