/**
 * The desktop shared entry provides business views, host adapters, and base controls from a single module. On load it
 * registers the Chinese and English dictionaries, imports the shared CSS and fonts, and installs menu focus handling.
 * Callers consume the standalone declarations and build output from this entry.
 */
import "./app/register-locales";

export { ResourceSelect, ResourceSelectItem } from "./features/resources/ResourceSelect";
export { FormDialog } from "./components/FormDialog";
export {
    DesktopLogin,
    DesktopLanguageSelect,
    DesktopSettingsSections,
    DesktopOriginField,
    DesktopDiagnostics,
} from "./components/DesktopControls";
export { Button } from "./components/Button";
export { Sheet } from "./components/Sheet";
export { Spinner } from "./components/Spinner";
export { installBrowserDiagnostics } from "./transport/browser-logging";
export { useOperationFeedback } from "./components/operation-feedback";
export { ApiError, installHostTransport, scopeAgentFormSignal, type HostTransport } from "./transport/api";
export type { Workspace } from "./features/workspaces/adapters";
export { canonicalBytes } from "@veriq/contracts";
export { WorkspaceIdentityManager } from "./features/workspaces/identities/IdentityManager";
export { ResourceWorkspaceView } from "./features/resources/ResourceWorkspaceView";
export {
    CloudResourceAdapter,
    LocalResourceAdapter,
    type ResourceAdapter,
    type LocalResourceSnapshot,
} from "./features/resources/adapters";
export { reportDatabaseAccess } from "./features/reports/ReportDatabaseEvidence";
export { EvidenceConnections } from "./features/quality/evidence/EvidenceConnections";
export { ReportWorkspaceView } from "./features/reports/ReportPage";
export {
    CloudReportAdapter,
    LocalReportAdapter,
    type ReportAdapter,
    type LocalReportSnapshot,
} from "./features/reports/adapters";
export { BundleWorkspaceView } from "./features/bundles/BundlePage";
export { CloudBundleAdapter, type BundleAdapter } from "./features/bundles/adapters";
export { DesktopManagementForm } from "./app/agent-forms/DesktopManagementForm";
export { DesktopAgentWorkspaceView as AgentWorkspaceView } from "./app/agent-forms/DesktopAgentWorkspaceView";
export {
    formLabel,
    type WorkspaceCapability,
    type WorkspaceFormReference,
} from "./features/agent/forms/workspace-forms";
export type { WorkspaceFormDestination } from "./app/agent-forms/form-destination";
export { CloudAgentAdapter } from "./features/agent/adapters";
export { AiWorkspaceView } from "./features/ai/AiPage";
export { CloudAiAdapter } from "./features/ai/adapters";
export { editorI18n } from "./features/resources/i18n";
export { aiI18n } from "./features/ai/i18n";
export { AccountPreferences, useSavePreference } from "./app/AccountPreferences";
export { useTableTimestamp } from "./i18n/display-time-zone";
export { DataTable, Table, TableBody, TableStateCell, TableViewport } from "./components/table-view";
export { TableActionCell, TableActionHeader } from "./components/TableActions";
export { canExportWorkspaceTable, hasWorkspacePermission } from "./features/workspaces/workspace-access";
export { RolePolicy } from "./features/workspaces/RolePolicy";
import "./styles/style.css";
import "./styles/admin.css";
import "./styles/web-theme.css";
import "./features/accounts/auth.css";
export { Icon as NavigationIcon } from "./app/layout";
export { AuthFrame } from "./app/auth-layout";
export { useApplicationTitle } from "./app/application-title";
export { AuthCard } from "./features/accounts/AuthCard";
export { DesktopConsole } from "./app/DesktopConsole";

/**
 * A desktop host can place the shared locale Provider and native language controls inside its own window shell and
 * keep using the same persisted preference and controlled instance bridge; this export does not introduce a
 * BrowserRouter and does not require the host to load a remote Web page.
 */
export { AppLocaleProvider, LanguageControl } from "./i18n/locale-ui";
export { appI18n, setAppLanguage, tx, useAppLocale } from "./i18n/locale";

export { RecordingStepConfiguration } from "./features/resources/cases/CaseEditor";
export type { VersionOption as RecordingVersionOption } from "./features/resources/fields";

export { validateCaseSchema as validateRecordingCase } from "@veriq/contracts";

export {
    TemporaryTableScope,
    useTemporaryTable,
    TemporaryTableStatus,
    type TemporaryTableTransport,
    type TemporaryPage,
    type TemporaryTableKind,
    type TemporaryRow,
    type TemporaryContext,
} from "./features/temporary-tables/temporary-table";
export type { Page, PageQuery, CollectionQuery } from "./lib/page-query";
export { useCollectionPage, CollectionControls } from "./components/collection-page";
export type { ResourceVersionOption, ResourceVersionDetail } from "./features/resources/adapters";

export { VersionSelectionScope, VersionSelection } from "./features/resources/version-selection";
export { latestTask } from "./lib/latest-task";
export { Field as RecordingField, Select as RecordingSelect, SelectItem as RecordingSelectItem } from "./components";
export { AriaRoleCombobox } from "./features/resources/catalog/AriaRoleCombobox";
export { ariaRoleDescriptions } from "./features/resources/catalog/aria-role-labels";
export { validateSchema as validateRecordingSchema } from "@veriq/contracts";
export { ariaRoles, isStaticLocatorSelector } from "@veriq/contracts";
