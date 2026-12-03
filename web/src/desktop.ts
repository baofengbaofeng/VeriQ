/**
 * 桌面共享入口以同一个模块提供业务视图、宿主适配器和基础控件。加载时登记中英文词典、引入公共 CSS
 * 和字体，并安装菜单焦点处理。调用方从本入口消费独立声明和构建产物。
 */
import "./app/register-locales";

export { FormDialog } from "./components/FormDialog";
export { installBrowserDiagnostics } from "./transport/browser-logging";
export { useOperationFeedback } from "./components/operation-feedback";
export { ApiError, installHostTransport, scopeAgentFormSignal, type HostTransport } from "./transport/api";
export { type Workspace } from "./features/workspaces/adapters";
export { canonicalBytes } from "@veriq/contracts";
export { WorkspaceIdentityManager } from "./features/workspaces/identities/IdentityManager";
export { ResourceWorkspaceView } from "./features/resources/ResourceWorkspaceView";
export {
    CloudResourceAdapter,
    LocalResourceAdapter,
    type ResourceAdapter,
    type LocalResourceSnapshot,
} from "./features/resources/adapters";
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
export { DataTable } from "./components/table-view";
export { canExportWorkspaceTable, hasWorkspacePermission } from "./features/workspaces/workspace-access";
export { RolePolicy } from "./features/workspaces/RolePolicy";
import "./styles/style.css";
import "./components/menu-focus";

/**
 * 桌面可把共享语言 Provider 与原生语言控件放进自身窗口壳，继续使用同一持久化偏好和受控实例桥接；此导出不引入
 * BrowserRouter，也不会要求宿主加载远程 Web 页面。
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
export { type Page, type PageQuery, type CollectionQuery } from "./lib/page-query";
export { useCollectionPage, CollectionControls } from "./components/collection-page";
export type { ResourceVersionOption, ResourceVersionDetail } from "./features/resources/adapters";

export { VersionSelectionScope, VersionSelection } from "./features/resources/version-selection";
export { latestTask } from "./lib/latest-task";
export { Field as RecordingField, Select as RecordingSelect, SelectItem as RecordingSelectItem } from "./components";
export { AriaRoleCombobox } from "./features/resources/catalog/AriaRoleCombobox";
export { ariaRoleDescriptions } from "./features/resources/catalog/aria-role-labels";
export { validateSchema as validateRecordingSchema } from "@veriq/contracts";
export { ariaRoles, isStaticLocatorSelector } from "@veriq/contracts";
