/**
 * 设置页的横向导航与认证分区的纵向导航共用手动激活规则，方向键移动焦点，回车、空格和点击才显示对应面板。
 */
import { SettingsTabList } from "../../components/SettingsTabs";
import { tx } from "../../i18n/locale";

/**
 * 设置标签共用稳定路由值、面板标识与图标；认证配置深链接使用固定值，不受界面语言切换影响。
 */
export const settingsTabs = [
    { id: "basic", label: "Basic information", icon: "settings" },
    { id: "members", label: "Members", icon: "admin" },
    { id: "auth-credentials", label: "Authentication and credentials", icon: "account" },
    { id: "ai-providers", label: "AI providers", icon: "ai-settings" },
    { id: "role-policy", label: "Role permissions", icon: "admin" },
] as const;
/**
 * 仅接受设置标签表中列出的路由查询值，外部链接携带其他值时由调用方退回默认的基本信息面板。
 */
export type SettingsTab = (typeof settingsTabs)[number]["id"];

/**
 * 工作区一级导航保留带图标的下划线布局，接收路由选项并把激活动作交给调用方更新浏览器地址及历史记录。
 */
export function SettingsTabs({
    selected,
    prefix,
    activate,
    canConfigurePermissions,
}: {
    selected: SettingsTab;
    prefix: string;
    activate: (tab: SettingsTab) => void;
    canConfigurePermissions: boolean;
}) {
    return (
        <SettingsTabList
            tabs={visibleSettingsTabs(canConfigurePermissions).map((tab) => ({ ...tab, label: tx(tab.label) }))}
            selected={selected}
            prefix={prefix}
            activate={activate}
            label={tx("Workspace settings")}
            className="vq-settings-tabs"
        />
    );
}

export const visibleSettingsTabs = (canConfigurePermissions: boolean) =>
    settingsTabs.filter((tab) => canConfigurePermissions || tab.id !== "role-policy");
