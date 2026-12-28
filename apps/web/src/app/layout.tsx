import { AccountPreferences, PreferenceNotice, useSavePreference } from "./AccountPreferences";
import { resourcePageAt } from "../features/resources/resource-routes";
import { aiGenerationAnalysisPath, aiHistoryPath } from "../features/ai/ai-routes";
import { reportDiagnosticTarget, reportOverviewSearch } from "../features/reports/report-location";
/**
 * App shell: after sign-in the left column is a full-height sidebar, and the right column's sticky header groups
 * workspace, theme, notifications, and account actions while the content area scrolls independently. Guests have no
 * sidebar; the header's horizontal brand mark serves as the entry instead, and all copy is displayed monolingually
 * through tx, re-rendering when the current language changes.
 */

import { useContext, useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link, matchPath, NavLink, useLocation, useNavigate } from "react-router-dom";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Avatar, Input } from "../components";
import { Tooltip } from "../components/Tooltip";
import { SheetLayoutProvider } from "../components/sheet-layout";
import { Auth } from "../features/accounts/auth-context";
import { tx, useAppLocale } from "../i18n/locale";
import { LanguageDropdown } from "../i18n/locale-ui";
import { WorkspaceControls } from "../features/workspaces/WorkspaceControls";
import { AgentPanel } from "./agent-forms/AgentPanel";
import { useInbox } from "../features/notifications/InboxProvider";
import { NewInboxNotices } from "../features/notifications/NewInboxNotices";
import { catalogDetailRoute, catalogListPath } from "../features/resources/catalog/catalog-routes";
import { datasetDetailRoute, datasetListPath } from "../features/resources/datasets/dataset-routes";
import { ThemeToggle, useThemePreference } from "./theme-toggle";
import { DesktopHost } from "./desktop-host";
import { PageGuide } from "./guides/PageGuide";
import { localTimeZone, useDisplayTimeZone } from "../i18n/display-time-zone";

import { NavigationGroup } from "../components/NavigationGroup";
import { NavigationIcon as Icon } from "../components/NavigationIcon";
import { Breadcrumb } from "../components/Breadcrumb";
import { PageLoadingArea } from "../components/PageLoading";
import logoLight from "../../../../assets/branding/verifyquality-logo-light.svg";
import logoDark from "../../../../assets/branding/verifyquality-logo-dark.svg";
import logoIcon from "../../../../assets/branding/veriq-logo.svg";

export { Icon };
/**
 * Reuse TailAdmin's single-link and submenu data structure, saving expansion preferences under stable identifiers;
 * translation is resolved only at render time.
 */
type MenuGroup = {
    icon: string;
    label: string;
    items: { path: string; label: string; icon: string; breadcrumbLabel?: string }[];
};
const authoring: MenuGroup = {
    icon: "design",
    label: "测试设计",
    items: [
        {
            path: "/resources/requirements",
            label: "Requirement docs",
            icon: "nav-document",
            breadcrumbLabel: "Requirement documents",
        },
        { path: "/resources/element-catalogs", label: "Element catalogs", icon: "nav-catalog" },
        { path: datasetListPath, label: "Datasets", icon: "nav-database" },
        { path: "/resources/fixtures", label: "Fixtures", icon: "nav-flask" },
        { path: "/resources/assertion", label: "Assertion", icon: "code-check" },
        {
            path: "/resources/environments",
            label: "Environments",
            icon: "globe",
            breadcrumbLabel: "Execution environments",
        },
        { path: "/resources/flows", label: "Flows", icon: "nav-workflow" },
        { path: "/resources/cases", label: "Cases", icon: "nav-case" },
        { path: "/resources/suites", label: "Suites", icon: "archive" },
    ],
};
const execution: MenuGroup = {
    icon: "execution",
    label: "执行",
    items: [
        { path: "/execution-plans", label: "Plans", icon: "nav-calendar" },
        { path: "/runtimes", label: "Runtimes", icon: "nav-device" },
        { path: "/reports", label: "Reports", icon: "nav-report" },
    ],
};
const quality: MenuGroup = {
    icon: "code-check",
    label: "Quality management",
    items: [
        { path: "/quality/dashboard", label: "Quality dashboard", icon: "nav-dashboard" },
        { path: "/quality/manual-tests", label: "Manual tests", icon: "nav-checklist" },
        { path: "/quality/test-defects", label: "Test defects", icon: "nav-bug" },
    ],
};
const aiNavigation: MenuGroup = {
    icon: "ai-settings",
    label: "AI",
    items: [
        { path: aiGenerationAnalysisPath, label: "Generation & Analysis", icon: "agent-assistant" },
        { path: aiHistoryPath, label: "Call history", icon: "nav-history" },
    ],
};
const administration: MenuGroup = {
    icon: "admin",
    label: "系统管理",
    items: [
        { path: "/admin/users", label: "Users", icon: "admin" },
        { path: "/admin/config", label: "Runtime configuration", icon: "admin" },
        { path: "/admin/audit", label: "Operation audit", icon: "nav-audit" },
    ],
};

/**
 * Path descriptions reuse the sidebar items' copy; sidebar groups have no standalone page so they show text only,
 * while standalone entries and returnable parents use existing routes.
 */
type BreadcrumbItem = { label: string; to?: string };
const breadcrumbRoutes = new Map<string, readonly BreadcrumbItem[]>([
    ["/account", [{ label: "Profile" }]],
    ["/workspaces", [{ label: "Workspace settings" }]],
    [
        "/reports/audit",
        [{ label: execution.label }, { label: "Reports", to: "/reports" }, { label: "Operation audit" }],
    ],
    ["/integrations/mcp/review", [{ label: "Review MCP operation" }]],
    ["/notifications", [{ label: "Notifications" }]],
    ["/invitations/accept", [{ label: "Accept Workspace invitation" }]],
    ["/login", [{ label: "Sign in to VeriQ" }]],
    ["/setup", [{ label: "Set up VeriQ" }]],
    ["/reset", [{ label: "Reset your password" }]],
    ["/reset/confirm", [{ label: "Reset your password", to: "/reset" }, { label: "Choose a new password" }]],
    ["/component-preview", [{ label: "Component preview", to: "/component-preview" }]],
    ...[authoring, execution, quality, aiNavigation, administration].flatMap((group) =>
        group.items.map(
            (item) => [item.path, [{ label: group.label }, { label: item.breadcrumbLabel ?? item.label }]] as const,
        ),
    ),
]);

/**
 * The console and guest pages share icon paths. Only the route path is read; invitation or reset tokens and page filter
 * conditions do not enter links or displayed text.
 * Independent loading and failure pages explicitly override the current item, and the home redirect shows only one home
 * item.
 */
export function PageBreadcrumb({
    currentLabel,
    descendants = [],
    guideRoute,
    showGuide = !currentLabel || !!guideRoute,
}: {
    currentLabel?: string;
    /**
     * Localized entries from the page's own navigation model.
     */
    descendants?: readonly BreadcrumbItem[];
    guideRoute?: string;
    showGuide?: boolean;
}) {
    useAppLocale();
    const { pathname, search, state } = useLocation();
    const path = pathname.toLowerCase().replace(/\/+$/, "") || "/";
    const resourceDetail = resourcePageAt(path);
    const datasetTrail: BreadcrumbItem[] | undefined = matchPath(datasetDetailRoute, path)
        ? [{ label: authoring.label }, { label: "Datasets", to: datasetListPath }, { label: "Dataset details" }]
        : matchPath(catalogDetailRoute, path)
          ? [
                { label: authoring.label },
                { label: "Element catalogs", to: catalogListPath },
                { label: "Element catalog details" },
            ]
          : resourceDetail
            ? [
                  { label: authoring.label },
                  { label: resourceDetail.label, to: resourceDetail.path },
                  { label: resourceDetail.detail },
              ]
            : undefined;
    const reportParams = new URLSearchParams(search);
    const diagnostic = reportDiagnosticTarget(reportParams);
    const reportTrail =
        path === "/reports" && reportParams.has("workspaceId") && reportParams.has("runId")
            ? [
                  { label: execution.label },
                  { label: "Reports", to: "/reports" },
                  ...(diagnostic
                      ? [
                            { label: "Run report", to: `/reports?${reportOverviewSearch(reportParams)}` },
                            { label: "Diagnostic execution attempts" },
                        ]
                      : [{ label: "Run report" }]),
              ]
            : undefined;
    const items = currentLabel
        ? [{ label: currentLabel }]
        : (reportTrail ?? datasetTrail ?? breadcrumbRoutes.get(path) ?? [{ label: "Page not found" }]);
    const trail: BreadcrumbItem[] =
        path === "/" && !currentLabel ? [{ label: "Home" }] : [{ label: "Home", to: "/" }, ...items];
    const breadcrumb = (
        <Breadcrumb
            label={tx("Breadcrumb")}
            items={[
                ...trail.map(({ label, to }) => ({
                    label: tx(label),
                    to,
                    state:
                        datasetTrail &&
                        (to === datasetListPath || to === catalogListPath || to === resourceDetail?.path)
                            ? state
                            : undefined,
                })),
                ...descendants,
            ]}
        />
    );
    if (!showGuide) return breadcrumb;
    return (
        <div className="vq-breadcrumb-row">
            {breadcrumb}
            <PageGuide route={guideRoute} />
        </div>
    );
}

/**
 * When a deep link is opened directly or the browser navigates forward and back, the group containing the target
 * expands with the route; a manual collapse affects only the current group.
 */
function SidebarGroup({
    group,
    open,
    current,
    collapsed,
    onToggle,
}: {
    group: MenuGroup;
    open: boolean;
    current: boolean;
    collapsed: boolean;
    onToggle: () => void;
}) {
    return (
        <NavigationGroup
            label={tx(group.label)}
            icon={group.icon}
            current={current}
            collapsed={collapsed}
            open={open}
            onToggle={onToggle}
        >
            {group.items.map((item) => {
                const label = tx(item.label);
                return (
                    <Tooltip key={item.path} content={collapsed ? label : null} side="right" focusable={collapsed}>
                        <NavLink className="vq-nav-sub" aria-label={collapsed ? label : undefined} to={item.path}>
                            <Icon name={item.icon} />
                            {!collapsed && <span>{label}</span>}
                        </NavLink>
                    </Tooltip>
                );
            })}
        </NavigationGroup>
    );
}

/**
 * Both navigation and reopening the menu expand the group containing the current path according to the route's own
 * matching rules, preserving the user's collapse choices for other groups.
 */
function groupContainsRoute(group: MenuGroup, pathname: string) {
    return group.items.some((item) => matchPath({ path: item.path, end: false }, pathname));
}
export function SidebarLogo({ collapsed = false }: { collapsed?: boolean }) {
    return collapsed ? (
        <img src={logoIcon} width="32" height="32" alt="VeriQ" />
    ) : (
        <>
            <img className="vq-brand-light" src={logoLight} alt="VeriQ" />
            <img className="vq-brand-dark" src={logoDark} alt="VeriQ" />
        </>
    );
}

/*
 * The sidebar keeps independent group expansion and reveals the active route's group on navigation.
 */
function Sidebar({ collapsed, onLogout }: { collapsed: boolean; onLogout: () => void }) {
    useAppLocale();
    const { user } = useContext(Auth);
    const location = useLocation();
    const desktop = useContext(DesktopHost);
    const [collapsedGroups, setCollapsedGroups] = useState<MenuGroup[]>([]);
    const navigation = useRef<HTMLElement>(null);
    // biome-ignore lint/correctness/useExhaustiveDependencies: the active link changes with the route.
    useLayoutEffect(() => {
        // Reveal the destination in either sidebar without moving focus or scrolling the page.
        const nav = navigation.current;
        const current = nav?.querySelector('[aria-current="page"]')?.getBoundingClientRect();
        if (!nav || !current?.height) return;
        const viewport = nav.getBoundingClientRect();
        if (current.top < viewport.top) nav.scrollTop += current.top - viewport.top;
        else if (current.bottom > viewport.bottom) nav.scrollTop += current.bottom - viewport.bottom;
    }, [collapsed, collapsedGroups, location.pathname]);
    useEffect(() => {
        setCollapsedGroups((groups) => groups.filter((group) => !groupContainsRoute(group, location.pathname)));
    }, [location]);
    const renderGroup = (group: MenuGroup) => (
        <SidebarGroup
            group={group}
            open={!collapsedGroups.includes(group)}
            current={groupContainsRoute(group, location.pathname)}
            collapsed={collapsed}
            onToggle={() =>
                setCollapsedGroups((groups) =>
                    groups.includes(group) ? groups.filter((item) => item !== group) : [...groups, group],
                )
            }
        />
    );
    return (
        <aside className="vq-sidebar" id="vq-sidebar" data-collapsed={collapsed}>
            <div className="vq-sidebar-header">
                <Link to="/" className="vq-sidebar-brand" aria-label="VeriQ">
                    <SidebarLogo collapsed={collapsed} />
                </Link>
            </div>
            <nav ref={navigation} className="vq-nav" id="vq-navigation" aria-label={tx("Main navigation")}>
                {renderGroup(authoring)}
                {renderGroup(execution)}
                {renderGroup(quality)}
                {renderGroup(aiNavigation)}
                {user?.systemAdmin && renderGroup(administration)}
                {desktop && (
                    <Tooltip content={collapsed ? tx("Desktop tools") : null} side="right" focusable={collapsed}>
                        <button
                            type="button"
                            className="vq-nav-item"
                            aria-label={tx("Desktop tools")}
                            onClick={desktop.tools}
                        >
                            <Icon name="nav-device" />
                            {!collapsed && <span>{tx("Desktop tools")}</span>}
                        </button>
                    </Tooltip>
                )}
            </nav>
            <div className="vq-sidebar-footer">
                <UserMenu collapsed={collapsed} onLogout={onLogout} />
            </div>
        </aside>
    );
}
const timeZoneChoices = [...new Set(["UTC", localTimeZone, ...Intl.supportedValuesOf("timeZone")])].map(
    (zone) => [zone, zone] as const,
);

function preferenceSearch(text: string) {
    return text
        .toLowerCase()
        .replace(/[/_\s]+/gu, " ")
        .trim();
}

function AccountPreferenceMenu<Value extends string>({
    icon,
    label,
    value,
    choices,
    onChange,
    searchable = false,
}: {
    icon: string;
    label: string;
    value: Value;
    choices: readonly (readonly [Value, string])[];
    onChange: (value: Value) => void;
    searchable?: boolean;
}) {
    const [open, setOpen] = useState(false);
    const [search, setSearch] = useState("");
    const trigger = useRef<HTMLDivElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const searchInput = useRef<HTMLInputElement>(null);
    const focusSearch = useRef(false);
    const [breakpoint] = useState(() => window.matchMedia("(max-width: 520px)"));
    const [inline, setInline] = useState(breakpoint.matches);
    useLayoutEffect(() => {
        const resize = () => setInline(breakpoint.matches);
        breakpoint.addEventListener("change", resize);
        return () => breakpoint.removeEventListener("change", resize);
    }, [breakpoint]);

    function changeOpen(next: boolean) {
        setOpen(next);
        if (!next) {
            focusSearch.current = false;
            setSearch("");
        }
    }

    const term = preferenceSearch(search);
    const shown = open ? choices.filter(([, text]) => preferenceSearch(text).includes(term)) : [];
    const menu = (
        <DropdownMenu.SubContent
            ref={content}
            className="vq-menu vq-preference-menu"
            data-searchable={searchable || undefined}
            sideOffset={3}
            alignOffset={-2}
            collisionPadding={8}
            onFocus={() => {
                if (!focusSearch.current) return;
                focusSearch.current = false;
                // Radix gives its first radio item focus while opening a submenu by keyboard.
                requestAnimationFrame(() => searchInput.current?.focus({ preventScroll: true }));
            }}
            onEscapeKeyDown={(event) => {
                event.preventDefault();
                changeOpen(false);
                trigger.current?.focus();
            }}
        >
            {searchable && (
                <Input
                    ref={searchInput}
                    className="vq-preference-search"
                    type="search"
                    aria-label={tx("Search time zones")}
                    placeholder={tx("Search time zones")}
                    value={search}
                    onChange={(event) => setSearch(event.currentTarget.value)}
                    onKeyDown={(event) => {
                        if (event.key === "Escape") return;
                        event.stopPropagation();
                        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                            event.preventDefault();
                            const options = content.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
                            if (options?.length) options[event.key === "ArrowDown" ? 0 : options.length - 1]?.focus();
                        }
                    }}
                />
            )}
            <DropdownMenu.RadioGroup
                className="vq-preference-options"
                value={value}
                onKeyDownCapture={(event) => {
                    if (!searchable || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                    const options = event.currentTarget.querySelectorAll('[role="menuitemradio"]');
                    const edge = event.key === "ArrowUp" ? options[0] : options[options.length - 1];
                    if (event.target !== edge) return;
                    event.preventDefault();
                    event.stopPropagation();
                    searchInput.current?.focus();
                }}
                onValueChange={(selected) => {
                    const choice = shown.find(([id]) => id === selected);
                    if (choice) onChange(choice[0]);
                }}
            >
                {shown.map(([id, text]) => (
                    <DropdownMenu.RadioItem key={id} value={id} className="vq-menu-item">
                        {text}
                        <DropdownMenu.ItemIndicator className="vq-preference-indicator">
                            <Icon name="check" />
                        </DropdownMenu.ItemIndicator>
                    </DropdownMenu.RadioItem>
                ))}
                {!shown.length && (
                    <div className="vq-preference-empty" role="status">
                        {tx("No matching time zones")}
                    </div>
                )}
            </DropdownMenu.RadioGroup>
        </DropdownMenu.SubContent>
    );
    return (
        <DropdownMenu.Sub open={open} onOpenChange={changeOpen}>
            <DropdownMenu.SubTrigger
                className="vq-menu-item"
                ref={trigger}
                onKeyDown={(event) => {
                    if (searchable && ["ArrowRight", "Enter", " "].includes(event.key)) focusSearch.current = true;
                }}
                onPointerMove={(event) => {
                    if (inline) event.preventDefault();
                }}
                onPointerLeave={(event) => {
                    if (inline && open) event.preventDefault();
                }}
            >
                <Icon name={icon} />
                {label}
                <span className="vq-preference-indicator">
                    <Icon name="chevron-right" />
                </span>
            </DropdownMenu.SubTrigger>
            {inline ? (
                open && <div className="vq-preference-inline">{menu}</div>
            ) : (
                <DropdownMenu.Portal>{menu}</DropdownMenu.Portal>
            )}
        </DropdownMenu.Sub>
    );
}

/**
 * The sidebar account menu hands off focus to the selected route.
 */
export function UserMenu({ collapsed, onLogout }: { collapsed: boolean; onLogout: () => void }) {
    const { language, setLanguage } = useAppLocale();
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const desktop = useContext(DesktopHost);
    const unreadDescription = useId();
    const { user } = useContext(Auth);
    const { snapshot } = useInbox();
    const timeZone = useDisplayTimeZone();
    const save = useSavePreference();
    const { dark, changeTheme } = useThemePreference();
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const leaving = useRef(false);
    const unreadCount = snapshot?.unreadCount ?? 0;
    if (!user) return null;
    return (
        <div className="vq-sidebar-account-row">
            <div className="vq-sidebar-account">
                {unreadCount > 0 && (
                    <span id={unreadDescription} className="vq-visually-hidden" role="status">
                        {tx("Unread notifications: {{count}}", { count: unreadCount })}
                    </span>
                )}
                <DropdownMenu.Root
                    open={open}
                    onOpenChange={(next) => {
                        // Only reopening the menu resets a later navigation intent.
                        if (next) leaving.current = false;
                        setOpen(next);
                    }}
                    modal={false}
                >
                    <DropdownMenu.Trigger
                        ref={trigger}
                        className="vq-user-trigger"
                        aria-label={collapsed ? user.displayName : undefined}
                        aria-describedby={unreadCount > 0 ? unreadDescription : undefined}
                    >
                        <span className="vq-account-avatar">
                            <Avatar name={user.displayName} showTitle={false} />
                            {unreadCount > 0 && <span className="vq-notification-dot" aria-hidden="true" />}
                        </span>
                        {!collapsed && <span className="vq-user-name">{user.displayName}</span>}
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                        <DropdownMenu.Content
                            className="vq-menu vq-profile-menu"
                            data-collapsed={collapsed || undefined}
                            side="top"
                            sideOffset={10}
                            collisionPadding={8}
                            onKeyDown={(event) => {
                                // Handle Escape here only after focus returns from a submenu.
                                if (
                                    !event.defaultPrevented &&
                                    event.key === "Escape" &&
                                    event.target instanceof Element &&
                                    event.target.closest('[role="menu"]') === event.currentTarget
                                ) {
                                    event.preventDefault();
                                    setOpen(false);
                                }
                            }}
                            align="start"
                            onCloseAutoFocus={(event) => {
                                // An old unmount must not take focus from a reopened menu.
                                if (
                                    leaving.current ||
                                    !trigger.current?.isConnected ||
                                    trigger.current.getAttribute("aria-expanded") === "true"
                                )
                                    event.preventDefault();
                            }}
                        >
                            <DropdownMenu.Label className="vq-menu-identity">
                                <strong>{user.displayName}</strong>
                                <span>{user.email}</span>
                            </DropdownMenu.Label>
                            <DropdownMenu.Separator className="vq-menu-separator" />
                            <DropdownMenu.Item
                                className="vq-menu-item"
                                onSelect={() => {
                                    leaving.current = pathname !== "/account";
                                    if (desktop?.docked && leaving.current)
                                        trigger.current?.focus({ preventScroll: true });
                                    void navigate("/account");
                                }}
                            >
                                <Icon name="settings" />
                                {tx("Account settings")}
                            </DropdownMenu.Item>
                            {desktop && (
                                <DropdownMenu.Item
                                    className="vq-menu-item"
                                    onSelect={() => {
                                        leaving.current = true;
                                        trigger.current?.focus({ preventScroll: true });
                                        desktop.settings();
                                    }}
                                >
                                    <Icon name="settings" />
                                    {tx("Desktop settings")}
                                </DropdownMenu.Item>
                            )}
                            <DropdownMenu.Item
                                className="vq-menu-item"
                                aria-describedby={unreadCount > 0 ? unreadDescription : undefined}
                                onSelect={() => {
                                    leaving.current = pathname !== "/notifications";
                                    if (desktop?.docked && leaving.current)
                                        trigger.current?.focus({ preventScroll: true });
                                    void navigate("/notifications");
                                }}
                            >
                                <Icon name="bell" />
                                {tx("Notifications")}
                                {unreadCount > 0 && (
                                    <span className="vq-preference-indicator vq-menu-unread" aria-hidden="true">
                                        <span className="vq-notification-dot" />
                                    </span>
                                )}
                            </DropdownMenu.Item>
                            {desktop && (
                                <AccountPreferenceMenu
                                    icon="robot"
                                    label={tx("Agent mode")}
                                    value={desktop.docked ? "enabled" : "off"}
                                    choices={[
                                        ["enabled", tx("Enable Agent mode")],
                                        ["off", tx("Turn off Agent mode")],
                                    ]}
                                    onChange={(next) => desktop.changeAgentMode(next === "enabled")}
                                />
                            )}
                            <AccountPreferenceMenu
                                icon={dark ? "moon" : "sun"}
                                label={tx("Theme")}
                                value={dark ? "dark" : "light"}
                                choices={[
                                    ["light", tx("Light theme")],
                                    ["dark", tx("Dark theme")],
                                ]}
                                onChange={(theme) => {
                                    changeTheme(theme);
                                    save({ theme });
                                }}
                            />
                            <AccountPreferenceMenu
                                icon="globe"
                                label={tx("Language")}
                                value={language}
                                choices={[
                                    ["en", "English"],
                                    ["zh", "中文"],
                                ]}
                                onChange={(language) => {
                                    setLanguage(language);
                                    if (language === "zh" || language === "en") save({ language });
                                }}
                            />
                            <AccountPreferenceMenu
                                icon="time-zone"
                                label={tx("Time zone")}
                                value={timeZone}
                                choices={timeZoneChoices}
                                onChange={(timeZone) => {
                                    save({ timeZone });
                                }}
                                searchable
                            />
                            <DropdownMenu.Separator className="vq-menu-separator" />
                            <DropdownMenu.Item className="vq-menu-item vq-sign-out" onSelect={onLogout}>
                                <Icon name="logout" />
                                {tx("Sign out")}
                            </DropdownMenu.Item>
                        </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                </DropdownMenu.Root>
            </div>
            {desktop?.docked ? <desktop.guide article="test-agent" iconOnly /> : <PageGuide iconOnly />}
        </div>
    );
}

/*
 * The authenticated top bar groups workspace controls at the left and keeps the Agent at its right edge.
 */
function Header({
    collapsed,
    onToggleCollapse,
    headerRef,
}: {
    collapsed: boolean;
    onToggleCollapse: () => void;
    headerRef: RefObject<HTMLElement>;
}) {
    useAppLocale();
    const { user } = useContext(Auth);
    return (
        <header className="vq-header" ref={headerRef}>
            {user ? (
                <button
                    type="button"
                    className="vq-hamburger"
                    aria-label={tx("Toggle sidebar")}
                    aria-controls="vq-sidebar"
                    aria-expanded={!collapsed}
                    onClick={onToggleCollapse}
                >
                    <Icon name="menu" />
                </button>
            ) : (
                <Link to="/" className="vq-sidebar-brand vq-header-brand" aria-label="VeriQ">
                    <img className="vq-brand-light" src={logoLight} alt="VeriQ" />
                    <img className="vq-brand-dark" src={logoDark} alt="VeriQ" />
                </Link>
            )}
            {user && <WorkspaceControls visible canCreate={user.systemAdmin} />}
            {user ? (
                <div className="vq-header-agent">
                    <AgentPanel />
                </div>
            ) : (
                <div className="vq-header-tools">
                    <ThemeToggle />
                    <LanguageDropdown />
                </div>
            )}
        </header>
    );
}

/*
 * The app shell forms two horizontal columns: after sign-in the left column renders the full-height sidebar, and the
 * right column fixes the header and carries the content; guests keep only the right column, and the main area still
 * keeps the main-content anchor for skip-link focus. The collapsed state is maintained locally by the header button
 * and drives both the sidebar width and the button's expanded semantics.
 */
export function AppShell({ children, onLogout }: { children: ReactNode; onLogout: () => void }) {
    const { user } = useContext(Auth);
    const desktop = useContext(DesktopHost);
    const shell = <ConsoleShell onLogout={onLogout}>{children}</ConsoleShell>;
    return user && !desktop ? (
        <AccountPreferences key={user.id} owner={user.id}>
            {shell}
        </AccountPreferences>
    ) : (
        shell
    );
}

function ConsoleShell({ children, onLogout }: { children: ReactNode; onLogout: () => void }) {
    const { user } = useContext(Auth);
    const [collapsed, setCollapsed] = useState(false);
    const body = useRef<HTMLElement>(null);
    const header = useRef<HTMLElement>(null);
    return (
        <SheetLayoutProvider body={body} header={header}>
            <div className="vq-shell">
                {user ? <Sidebar collapsed={collapsed} onLogout={onLogout} /> : null}
                <div className="vq-main">
                    <Header
                        collapsed={collapsed}
                        onToggleCollapse={() => setCollapsed(!collapsed)}
                        headerRef={header}
                    />
                    <main id="main-content" className="vq-content vq-sheet-layout-body" ref={body} tabIndex={-1}>
                        <NewInboxNotices />
                        <div className="vq-content-inner">
                            <PageBreadcrumb showGuide={!user} />
                            <PreferenceNotice />
                            <PageLoadingArea>{children}</PageLoadingArea>
                        </div>
                    </main>
                </div>
            </div>
        </SheetLayoutProvider>
    );
}
