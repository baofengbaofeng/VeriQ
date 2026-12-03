/**
 * 由 generate-operations.mjs 根据明确的桌面白名单和 OpenAPI 自动生成，业务请求类型只允许固定操作
 * 与契约正文；请修改生成器并重新生成，禁止直接扩张宿主权限。
 */
import type { PlatformComponents } from "@veriq/contracts";
type S = PlatformComponents["schemas"];
export type CloudOperation =
    | {
          operation: "session";
      }
    | {
          operation: "logout";
          data: S["Empty"];
      }
    | {
          operation: "listWorkspaces";
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createWorkspace";
          data: S["WorkspaceWrite"];
      }
    | {
          operation: "getWorkspace";
          params: {
              workspaceId: string;
          };
      }
    | {
          operation: "renameWorkspace";
          params: {
              workspaceId: string;
          };
          data: S["WorkspaceRename"];
      }
    | {
          operation: "archiveWorkspace";
          params: {
              workspaceId: string;
          };
          agentFormTurnId?: string;
      }
    | {
          operation: "listMembers";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "updateMember";
          params: {
              workspaceId: string;
              userId: string;
          };
          data: S["MemberWrite"];
          agentFormTurnId?: string;
      }
    | {
          operation: "removeMember";
          params: {
              workspaceId: string;
              userId: string;
          };
          agentFormTurnId?: string;
      }
    | {
          operation: "inviteMember";
          params: {
              workspaceId: string;
          };
          data: S["InviteRequest"];
          agentFormTurnId?: string;
      }
    | {
          operation: "listInvitations";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "listResources";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createResource";
          params: {
              workspaceId: string;
          };
          data: S["ResourceCreate"];
          agentFormTurnId?: string;
      }
    | {
          operation: "listDatasetCopySources";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "copyDataset";
          params: {
              workspaceId: string;
          };
          data: S["DatasetCopyRequest"];
          agentFormTurnId?: string;
      }
    | {
          operation: "getResource";
          params: {
              workspaceId: string;
              resourceId: string;
          };
      }
    | {
          operation: "updateResource";
          params: {
              workspaceId: string;
              resourceId: string;
          };
          data: S["ResourceUpdate"];
          agentFormTurnId?: string;
      }
    | {
          operation: "getDraft";
          params: {
              workspaceId: string;
              resourceId: string;
          };
      }
    | {
          operation: "updateDraft";
          params: {
              workspaceId: string;
              resourceId: string;
          };
          data: S["DraftWrite"];
          agentFormTurnId?: string;
      }
    | {
          operation: "previewHttpDataset";
          params: {
              workspaceId: string;
              resourceId: string;
          };
          data: S["HttpDatasetPreviewRequest"];
      }
    | {
          operation: "validateResource";
          params: {
              workspaceId: string;
              resourceId: string;
          };
          data: S["ValidationRequest"];
          agentFormTurnId?: string;
      }
    | {
          operation: "publishResource";
          params: {
              workspaceId: string;
              resourceId: string;
          };
          data: S["PublishRequest"];
          agentFormTurnId?: string;
      }
    | {
          operation: "listVersions";
          params: {
              workspaceId: string;
              resourceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "getVersion";
          params: {
              workspaceId: string;
              resourceId: string;
              versionId: string;
          };
      }
    | {
          operation: "listDependents";
          params: {
              workspaceId: string;
              resourceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "getAgentSettings";
          params: {
              workspaceId: string;
          };
      }
    | {
          operation: "updateAgentSettings";
          params: {
              workspaceId: string;
          };
          data: S["AgentSettingsWrite"];
      }
    | {
          operation: "listAgentSessions";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createAgentSession";
          params: {
              workspaceId: string;
          };
          data: S["AgentSessionCreate"];
      }
    | {
          operation: "getAgentSession";
          params: {
              workspaceId: string;
              sessionId: string;
          };
      }
    | {
          operation: "archiveAgentSession";
          params: {
              workspaceId: string;
              sessionId: string;
          };
      }
    | {
          operation: "renameAgentSession";
          params: {
              workspaceId: string;
              sessionId: string;
          };
          data: S["AgentSessionRename"];
      }
    | {
          operation: "listAgentTurns";
          params: {
              workspaceId: string;
              sessionId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "submitAgentTurn";
          params: {
              workspaceId: string;
              sessionId: string;
          };
          data: S["AgentTurnSubmit"];
      }
    | {
          operation: "listAgentTasks";
          params: {
              workspaceId: string;
              sessionId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createAgentTask";
          params: {
              workspaceId: string;
              sessionId: string;
          };
          data: S["AgentTaskCreate"];
      }
    | {
          operation: "stopAgentTask";
          params: {
              workspaceId: string;
              sessionId: string;
              taskId: string;
          };
      }
    | {
          operation: "getAgentWorkspaceForm";
          params: {
              workspaceId: string;
              sessionId: string;
              turnId: string;
          };
      }
    | {
          operation: "streamAgentTurn";
          params: {
              workspaceId: string;
              sessionId: string;
          };
          data: S["AgentTurnSubmit"];
      }
    | {
          operation: "confirmAgentTurn";
          params: {
              workspaceId: string;
              sessionId: string;
              turnId: string;
          };
      }
    | {
          operation: "listExecutionPlans";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createExecutionPlan";
          params: {
              workspaceId: string;
          };
          data: S["ExecutionPlanWrite"];
      }
    | {
          operation: "getExecutionPlan";
          params: {
              workspaceId: string;
              planId: string;
          };
      }
    | {
          operation: "updateExecutionPlan";
          params: {
              workspaceId: string;
              planId: string;
          };
          data: S["ExecutionPlanWrite"];
      }
    | {
          operation: "deleteExecutionPlan";
          params: {
              workspaceId: string;
              planId: string;
          };
          data: S["ExecutionPlanArchive"];
      }
    | {
          operation: "listProviders";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createProvider";
          params: {
              workspaceId: string;
          };
          data: S["ProviderWrite"];
          agentFormTurnId?: string;
      }
    | {
          operation: "getProvider";
          params: {
              workspaceId: string;
              providerId: string;
          };
      }
    | {
          operation: "updateProvider";
          params: {
              workspaceId: string;
              providerId: string;
          };
          data: S["ProviderWrite"];
          agentFormTurnId?: string;
      }
    | {
          operation: "deleteProvider";
          params: {
              workspaceId: string;
              providerId: string;
          };
          agentFormTurnId?: string;
      }
    | {
          operation: "listServiceAccounts";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createServiceAccount";
          params: {
              workspaceId: string;
          };
          data: S["ServiceAccountCreate"];
          agentFormTurnId?: string;
      }
    | {
          operation: "triggerExecutionPlan";
          params: {
              workspaceId: string;
              planId: string;
          };
          data: S["TriggerRequest"];
          idempotencyKey: string;
      }
    | {
          operation: "listRuns";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createRun";
          params: {
              workspaceId: string;
          };
          data: S["RunCreate"];
          idempotencyKey: string;
      }
    | {
          operation: "getRun";
          params: {
              workspaceId: string;
              runId: string;
          };
      }
    | {
          operation: "cancelRun";
          params: {
              workspaceId: string;
              runId: string;
          };
          data: S["CancelRequest"];
      }
    | {
          operation: "getRunReport";
          params: {
              workspaceId: string;
              runId: string;
          };
      }
    | {
          operation: "getCIJUnit";
          params: {
              workspaceId: string;
              runId: string;
          };
      }
    | {
          operation: "getJob";
          params: {
              workspaceId: string;
              jobId: string;
          };
      }
    | {
          operation: "listRuntimes";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "getRuntime";
          params: {
              workspaceId: string;
              runtimeId: string;
          };
      }
    | {
          operation: "updateRuntimeGrants";
          params: {
              workspaceId: string;
              runtimeId: string;
          };
          data: S["RuntimeGrantWrite"];
          agentFormTurnId?: string;
      }
    | {
          operation: "updateRuntimeTrust";
          params: {
              workspaceId: string;
              runtimeId: string;
          };
          data: S["RuntimeTrustWrite"];
          agentFormTurnId?: string;
      }
    | {
          operation: "revokeRuntime";
          params: {
              workspaceId: string;
              runtimeId: string;
          };
          agentFormTurnId?: string;
      }
    | {
          operation: "approveEnrollment";
          params: {
              enrollmentId: string;
          };
          data: S["EnrollmentApprove"];
          agentFormTurnId?: string;
      }
    | {
          operation: "listBundles";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "getBundle";
          params: {
              workspaceId: string;
              bundleId: string;
          };
      }
    | {
          operation: "testProvider";
          params: {
              workspaceId: string;
              providerId: string;
          };
          data: S["AiConnectionRequest"];
      }
    | {
          operation: "generateDraft";
          params: {
              workspaceId: string;
          };
          data: S["GenerationRequest"];
      }
    | {
          operation: "listGenerations";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "getGeneration";
          params: {
              workspaceId: string;
              generationId: string;
          };
      }
    | {
          operation: "reviewGeneration";
          params: {
              workspaceId: string;
              generationId: string;
          };
          data: S["GenerationReview"];
      }
    | {
          operation: "getWorkspaceRolePolicy";
          params: {
              workspaceId: string;
          };
      }
    | {
          operation: "putWorkspaceRolePolicy";
          params: {
              workspaceId: string;
          };
          data: S["WorkspaceRolePolicyWrite"];
      }
    | {
          operation: "getWorkspaceAudit";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "issueServiceToken";
          params: {
              workspaceId: string;
              serviceAccountId: string;
          };
          data: S["ServiceTokenIssue"];
          agentFormTurnId?: string;
      }
    | {
          operation: "listServiceTokens";
          params: {
              workspaceId: string;
              serviceAccountId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "getValidationReceipt";
          params: {
              workspaceId: string;
              jobId: string;
          };
      }
    | {
          operation: "listNotifications";
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "markAllNotificationsRead";
          data: S["NotificationReadAllRequest"];
      }
    | {
          operation: "acknowledgeNotificationAgentReply";
          data: S["NotificationAgentSeenRequest"];
      }
    | {
          operation: "subscribeNotificationInbox";
          data: S["Empty"];
      }
    | {
          operation: "getNotification";
          params: {
              notificationId: string;
          };
      }
    | {
          operation: "markNotificationRead";
          params: {
              notificationId: string;
          };
          data: S["Empty"];
          agentFormTurnId?: string;
      }
    | {
          operation: "acceptNotificationInvitation";
          params: {
              notificationId: string;
          };
          data: S["Empty"];
          agentFormTurnId?: string;
      }
    | {
          operation: "getAccount";
      }
    | {
          operation: "changePassword";
          data: S["ChangePasswordRequest"];
      }
    | {
          operation: "listAccountSessions";
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "revokeAccountSessions";
          data: S["Empty"];
      }
    | {
          operation: "revokeAccountSession";
          params: {
              sessionId: string;
          };
      }
    | {
          operation: "getSystemAudit";
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "submitUiAudit";
          data: S["UiAuditBatch"];
      }
    | {
          operation: "listGlobalUsers";
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createGlobalUser";
          data: S["CreateUserRequest"];
      }
    | {
          operation: "updateGlobalUser";
          params: {
              userId: string;
          };
          data: S["UpdateUserRequest"];
      }
    | {
          operation: "issueUserResetLink";
          params: {
              userId: string;
          };
          data: S["Empty"];
      }
    | {
          operation: "revokeUserSessions";
          params: {
              userId: string;
          };
          data: S["Empty"];
      }
    | {
          operation: "revokeInvitation";
          params: {
              workspaceId: string;
              invitationId: string;
          };
          agentFormTurnId?: string;
      }
    | {
          operation: "previewResourceValidation";
          params: {
              workspaceId: string;
              resourceId: string;
          };
      }
    | {
          operation: "listCredentials";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createCredential";
          params: {
              workspaceId: string;
          };
          data: S["CredentialCreate"];
          agentFormTurnId?: string;
      }
    | {
          operation: "rotateCredential";
          params: {
              workspaceId: string;
              secretRef: string;
          };
          data: S["CredentialRotate"];
          agentFormTurnId?: string;
      }
    | {
          operation: "revokeCredential";
          params: {
              workspaceId: string;
              secretRef: string;
              versionId: string;
          };
          data: S["EmptyObject"];
          agentFormTurnId?: string;
      }
    | {
          operation: "listAuthAdapters";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "createAuthAdapter";
          params: {
              workspaceId: string;
          };
          data: S["AuthAdapterCreate"];
          agentFormTurnId?: string;
      }
    | {
          operation: "revokeAuthAdapter";
          params: {
              workspaceId: string;
              versionId: string;
          };
          data: S["EmptyObject"];
          agentFormTurnId?: string;
      }
    | {
          operation: "inspectEnrollment";
          data: S["EnrollmentInspect"];
      }
    | {
          operation: "disableServiceAccount";
          params: {
              workspaceId: string;
              serviceAccountId: string;
          };
          data: S["EmptyObject"];
          agentFormTurnId?: string;
      }
    | {
          operation: "revokeServiceToken";
          params: {
              workspaceId: string;
              serviceAccountId: string;
              tokenId: string;
          };
          data: S["EmptyObject"];
          agentFormTurnId?: string;
      }
    | {
          operation: "updateRuntimeCredentialDelivery";
          params: {
              workspaceId: string;
              runtimeId: string;
          };
          data: S["RuntimeCredentialDeliveryWrite"];
          agentFormTurnId?: string;
      }
    | {
          operation: "auditReconcileAttempt";
          params: {
              attemptId: string;
              workspaceId: string;
          };
          data: S["AdminReconcileRequest"];
      }
    | {
          operation: "getPublishedCompiledSource";
          params: {
              workspaceId: string;
              resourceId: string;
              versionId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "streamRunReport";
          params: {
              workspaceId: string;
              runId: string;
          };
          data: S["ReportStreamRequest"];
      }
    | {
          operation: "getAttemptHistory";
          params: {
              workspaceId: string;
              attemptId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "getAttemptArtifacts";
          params: {
              workspaceId: string;
              attemptId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "downloadAttemptArtifact";
          params: {
              workspaceId: string;
              attemptId: string;
              artifactId: string;
          };
      }
    | {
          operation: "getReportDisplay";
          params: {
              workspaceId: string;
              runId: string;
              attemptId: string;
          };
      }
    | {
          operation: "previewAiContext";
          params: {
              workspaceId: string;
          };
          data: S["GenerationRequest"];
      }
    | {
          operation: "cancelGeneration";
          params: {
              workspaceId: string;
              generationId: string;
          };
      }
    | {
          operation: "getCIReport";
          params: {
              workspaceId: string;
              runId: string;
          };
      }
    | {
          operation: "getWorkspaceOperationsMetrics";
          params: {
              workspaceId: string;
          };
      }
    | {
          operation: "getSampleWorkspacePackage";
      }
    | {
          operation: "createTableQuery";
          params: {
              workspaceId: string;
          };
          data: S["TableQueryCreate"];
      }
    | {
          operation: "queryTableRows";
          params: {
              workspaceId: string;
              queryId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "replaceTableQuery";
          params: {
              workspaceId: string;
              queryId: string;
          };
          data: S["TableQueryReplace"];
      }
    | {
          operation: "closeTableQuery";
          params: {
              workspaceId: string;
              queryId: string;
          };
      }
    | {
          operation: "listResourceVersionOptions";
          params: {
              workspaceId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "getResourceVersionOption";
          params: {
              workspaceId: string;
              versionId: string;
          };
      }
    | {
          operation: "getAgentTurn";
          params: {
              workspaceId: string;
              sessionId: string;
              turnId: string;
          };
      }
    | {
          operation: "previewTableImport";
          params: {
              workspaceId: string;
          };
          data: S["TableImportPreviewRequest"];
      }
    | {
          operation: "listRunReportCases";
          params: {
              workspaceId: string;
              runId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "listCompiledSourceFiles";
          params: {
              workspaceId: string;
              resourceId: string;
              versionId: string;
          };
          query?: Record<string, string | number | boolean>;
      }
    | {
          operation: "resolveExecutionPlan";
          params: {
              workspaceId: string;
          };
          data: S["ExecutionPlanWrite"];
      }
    | {
          operation: "getRunReportHeader";
          params: {
              workspaceId: string;
              runId: string;
          };
      };
