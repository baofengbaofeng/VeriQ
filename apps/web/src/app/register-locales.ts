import { registerAppLocale } from "../i18n/locale";
import { commonMessages } from "../i18n/locales/common";
import { interactionMessages } from "../i18n/locales/interaction";
import { editorI18n } from "../features/resources/i18n";
import { aiI18n } from "../features/ai/i18n";
import { agentMessages } from "../features/agent/i18n";
import { auditMessages } from "../features/audit/audit-messages";
import { accountsMessages } from "../features/accounts/accounts-messages";
import { workspacesMessages } from "../features/workspaces/workspaces-messages";
import { runtimesMessages } from "../features/runtimes/runtimes-messages";
import { plansMessages } from "../features/runs/plans-messages";
import { editorMessages } from "../features/resources/editor-messages";
import { mcpMessages } from "../features/mcp/mcp-messages";
import { notificationMessages } from "../features/notifications/notifications-messages";
import { manualMessages } from "../features/quality/manual/manual-messages";
import { testDefectMessages } from "../features/quality/defects/messages";
import { qualityDashboardMessages } from "../features/quality/dashboard/messages";
import { qualityEvidenceMessages } from "../features/quality/evidence/messages";

registerAppLocale(
    {
        ...commonMessages,
        ...auditMessages,
        ...agentMessages,
        ...accountsMessages,
        ...workspacesMessages,
        ...runtimesMessages,
        ...plansMessages,
        ...editorMessages,
        ...interactionMessages,
        ...notificationMessages,
        ...mcpMessages,
        ...manualMessages,
        ...testDefectMessages,
        ...qualityDashboardMessages,
        ...qualityEvidenceMessages,
        "Quality management": ["质量管理", "Quality management"],
    },
    [editorI18n, aiI18n],
);
