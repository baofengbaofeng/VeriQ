/**
 * The settings page's horizontal navigation and the vertical navigation of the authentication section share a
 * manual-activation rule: arrow keys move focus, and only Enter, Space, or a click reveals the corresponding panel.
 */
import { SettingsTabList } from "../../components/SettingsTabs";
import { tx } from "../../i18n/locale";

/**
 * Settings tabs share stable route values, panel IDs, and icons; the authentication configuration deep link uses
 * fixed values and is unaffected by UI language changes.
 */
export const settingsTabs = [
    { id: "basic", label: "Basic information", icon: "settings" },
    { id: "members", label: "Members", icon: "admin" },
    { id: "auth-credentials", label: "Authentication and credentials", icon: "account" },
    { id: "ai-providers", label: "AI providers", icon: "ai-settings" },
    { id: "role-policy", label: "Role permissions", icon: "admin" },
    { id: "evidence-sources", label: "Evidence sources", icon: "table" },
] as const;
/**
 * Accepts only route query values listed in the settings tab table; when an external link carries another value,
 * the caller falls back to the default basic-information panel.
 */
export type SettingsTab = (typeof settingsTabs)[number]["id"];

/**
 * The workspace's top-level navigation keeps the icon-bearing underline layout, accepts route options, and hands
 * activation to the caller to update the browser address and history.
 */
export function SettingsTabs({
    selected,
    prefix,
    activate,
    canConfigurePermissions,
    canManageEvidence,
}: {
    selected: SettingsTab;
    prefix: string;
    activate: (tab: SettingsTab) => void;
    canConfigurePermissions: boolean;
    canManageEvidence: boolean;
}) {
    return (
        <SettingsTabList
            tabs={visibleSettingsTabs(canConfigurePermissions, canManageEvidence).map((tab) => ({
                ...tab,
                label: tx(tab.label),
            }))}
            selected={selected}
            prefix={prefix}
            activate={activate}
            label={tx("Workspace settings")}
            className="vq-settings-tabs"
        />
    );
}

export const visibleSettingsTabs = (canConfigurePermissions: boolean, canManageEvidence: boolean) =>
    settingsTabs.filter(
        (tab) =>
            (canConfigurePermissions || tab.id !== "role-policy") &&
            (canManageEvidence || tab.id !== "evidence-sources"),
    );
