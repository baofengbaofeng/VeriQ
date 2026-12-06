import { resourcePageAt } from "../features/resources/resource-routes";
import { aiGenerationAnalysisPath, aiHistoryPath } from "../features/ai/ai-routes";
/**
 * App shell: after sign-in the left column is a full-height sidebar, and the right column's sticky header groups
 * workspace, theme, notifications, and account actions while the content area scrolls independently. Guests have no
 * sidebar; the header's horizontal brand mark serves as the entry instead, and all copy is displayed monolingually
 * through tx, re-rendering when the current language changes.
 */

import { useContext, useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Link, matchPath, NavLink, useLocation, useNavigate } from "react-router-dom";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Avatar } from "../components";
import { SheetLayoutProvider } from "../components/sheet-layout";
import { Auth } from "../features/accounts/auth-context";
import { tx, useAppLocale } from "../i18n/locale";
import { LanguageDropdown } from "../i18n/locale-ui";
import { WorkspaceControls } from "../features/workspaces/WorkspaceControls";
import { AgentPanel } from "./agent-forms/AgentPanel";
import { useInbox } from "../features/notifications/InboxProvider";
import { catalogDetailRoute, catalogListPath } from "../features/resources/catalog/catalog-routes";
import { datasetDetailRoute, datasetListPath } from "../features/resources/datasets/dataset-routes";
import { ThemeToggle, useThemePreference } from "./theme-toggle";
import { PageGuide } from "./guides/PageGuide";

import adminIcons from "../styles/admin-icons.svg?no-inline";
import logoLight from "../../../assets/branding/verifyquality-logo-light.svg";
import logoDark from "../../../assets/branding/verifyquality-logo-dark.svg";
import logoIcon from "../../../assets/branding/veriq-logo.svg";

/**
 * Menu icons reuse TailAdmin's outlines and the current text color; the readable name of a link or button always comes
 * from its text.
 */
function Icon({ name }: { name: string }) {
    return (
        <svg className="vq-nav-icon" aria-hidden="true" width="16" height="16">
            <use href={`${adminIcons}#${name}`} />
        </svg>
    );
}

/**
 * Reuse TailAdmin's single-link and submenu data structure, saving expansion preferences under stable identifiers;
 * translation is resolved only at render time.
 */
type MenuGroup = { icon: string; label: string; items: { path: string; label: string; breadcrumbLabel?: string }[] };
const authoring: MenuGroup = {
    icon: "design",
    label: "测试设计",
    items: [
        { path: "/resources/requirements", label: "Requirement docs", breadcrumbLabel: "Requirement documents" },
        { path: "/resources/element-catalogs", label: "Element catalogs" },
        { path: datasetListPath, label: "Datasets" },
        { path: "/resources/fixtures", label: "Fixtures" },
        { path: "/resources/assertion", label: "Assertion" },
        { path: "/resources/environments", label: "Environments", breadcrumbLabel: "Execution environments" },
        { path: "/resources/flows", label: "Flows" },
        { path: "/resources/cases", label: "Cases" },
        { path: "/resources/suites", label: "Suites" },
    ],
};
const execution: MenuGroup = {
    icon: "execution",
    label: "执行",
    items: [
        { path: "/execution-plans", label: "Plans" },
        { path: "/runtimes", label: "Runtimes" },
        { path: "/reports", label: "Reports" },
    ],
};
const quality: MenuGroup = {
    icon: "code-check",
    label: "Quality management",
    items: [
        { path: "/quality/dashboard", label: "Quality dashboard" },
        { path: "/quality/manual-tests", label: "Manual tests" },
        { path: "/quality/test-defects", label: "Test defects" },
    ],
};
const aiNavigation: MenuGroup = {
    icon: "ai-settings",
    label: "AI",
    items: [
        { path: aiGenerationAnalysisPath, label: "Generation & Analysis" },
        { path: aiHistoryPath, label: "Call history" },
    ],
};
const administration: MenuGroup = {
    icon: "admin",
    label: "系统管理",
    items: [
        { path: "/admin/users", label: "Users" },
        { path: "/admin/audit", label: "Operation audit" },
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
    ["/notifications", [{ label: "Notifications" }]],
    ["/invitations/accept", [{ label: "Accept Workspace invitation" }]],
    ["/login", [{ label: "Sign in to VeriQ" }]],
    ["/setup", [{ label: "Set up VeriQ" }]],
    ["/reset", [{ label: "Reset your password" }]],
    ["/reset/confirm", [{ label: "Reset your password", to: "/reset" }, { label: "Choose a new password" }]],
    ["/component-preview", [{ label: "Component preview" }]],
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
export function PageBreadcrumb({ currentLabel, guideRoute }: { currentLabel?: string; guideRoute?: string }) {
    useAppLocale();
    const { pathname, state } = useLocation();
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
    const items = currentLabel
        ? [{ label: currentLabel }]
        : (datasetTrail ?? breadcrumbRoutes.get(path) ?? [{ label: "Page not found" }]);
    const trail: BreadcrumbItem[] =
        path === "/" && !currentLabel ? [{ label: "Home" }] : [{ label: "Home", to: "/" }, ...items];
    const breadcrumb = (
        <nav className="vq-breadcrumb" aria-label={tx("Breadcrumb")}>
            <ol>
                {trail.map(({ label, to }, index) => (
                    <li key={label}>
                        {index > 0 && <Icon name="chevron-right" />}
                        {to ? (
                            <Link
                                to={to}
                                state={
                                    datasetTrail &&
                                    (to === datasetListPath || to === catalogListPath || to === resourceDetail?.path)
                                        ? state
                                        : undefined
                                }
                            >
                                {index === 0 && <Icon name="home" />}
                                {tx(label)}
                            </Link>
                        ) : (
                            <span aria-current={index === trail.length - 1 ? "page" : undefined}>
                                {index === 0 && <Icon name="home" />}
                                {tx(label)}
                            </span>
                        )}
                    </li>
                ))}
            </ol>
        </nav>
    );
    if (currentLabel && !guideRoute) return breadcrumb;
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
function SidebarGroup({ group, open, onToggle }: { group: MenuGroup; open: boolean; onToggle: () => void }) {
    const id = useId();
    return (
        <div className="vq-nav-group">
            <button
                type="button"
                className="vq-nav-item"
                aria-label={tx(group.label)}
                aria-expanded={open}
                aria-controls={id}
                onClick={onToggle}
            >
                <Icon name={group.icon} />
                <span>{tx(group.label)}</span>
                <Icon name="chevron" />
            </button>
            <div className="vq-nav-children" id={id} hidden={!open}>
                {group.items.map((item) => (
                    <NavLink className="vq-nav-sub" key={item.path} to={item.path}>
                        {tx(item.label)}
                    </NavLink>
                ))}
            </div>
        </div>
    );
}

/**
 * Both navigation and reopening the menu expand the group containing the current path according to the route's own
 * matching rules, preserving the user's collapse choices for other groups.
 */
function revealCurrentGroup(groups: MenuGroup[], pathname: string) {
    return groups.filter((group) => !group.items.some((item) => matchPath({ path: item.path, end: false }, pathname)));
}
/* The sidebar keeps independent group expansion and reveals the active route's group on navigation. */
function Sidebar({ collapsed, onLogout }: { collapsed: boolean; onLogout: () => void }) {
    useAppLocale();
    const { user } = useContext(Auth);
    const location = useLocation();
    const [collapsedGroups, setCollapsedGroups] = useState<MenuGroup[]>([]);
    useEffect(() => {
        setCollapsedGroups((groups) => revealCurrentGroup(groups, location.pathname));
    }, [location]);
    const renderGroup = (group: MenuGroup) => (
        <SidebarGroup
            group={group}
            open={!collapsedGroups.includes(group)}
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
                    {collapsed ? (
                        <img src={logoIcon} width="32" height="32" alt="VeriQ" />
                    ) : (
                        <>
                            <img className="vq-brand-light" src={logoLight} alt="VeriQ" />
                            <img className="vq-brand-dark" src={logoDark} alt="VeriQ" />
                        </>
                    )}
                </Link>
            </div>
            <nav className="vq-nav" id="vq-navigation" aria-label={tx("Main navigation")}>
                {renderGroup(authoring)}
                {renderGroup(execution)}
                {renderGroup(quality)}
                {renderGroup(aiNavigation)}
                {user?.systemAdmin && renderGroup(administration)}
            </nav>
            <UserMenu collapsed={collapsed} onLogout={onLogout} />
        </aside>
    );
}
/**
 * The language submenu reuses the current page's translation instance and closes naturally via the root menu after a
 * selection; pressing Escape only goes back one level, leaving keyboard focus on the language entry.
 */
function LanguageMenu() {
    const { language, setLanguage } = useAppLocale();
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLDivElement>(null);
    const [breakpoint] = useState(() => window.matchMedia("(max-width: 520px)"));
    const [inline, setInline] = useState(breakpoint.matches);
    useLayoutEffect(() => {
        const resize = () => setInline(breakpoint.matches);
        breakpoint.addEventListener("change", resize);
        return () => breakpoint.removeEventListener("change", resize);
    }, [breakpoint]);
    const choices = (
        <DropdownMenu.SubContent
            className="vq-menu vq-language-menu"
            sideOffset={3}
            alignOffset={-2}
            collisionPadding={8}
            onEscapeKeyDown={(event) => {
                event.preventDefault();
                setOpen(false);
                trigger.current?.focus();
            }}
        >
            <DropdownMenu.RadioGroup value={language} onValueChange={setLanguage}>
                {(["en", "zh"] as const).map((value) => (
                    <DropdownMenu.RadioItem key={value} value={value} className="vq-menu-item">
                        <Icon name={`locale-${value}`} />
                        {value === "en" ? "English" : "中文"}
                    </DropdownMenu.RadioItem>
                ))}
            </DropdownMenu.RadioGroup>
        </DropdownMenu.SubContent>
    );
    return (
        <DropdownMenu.Sub open={open} onOpenChange={setOpen}>
            <DropdownMenu.SubTrigger
                className="vq-menu-item"
                ref={trigger}
                onPointerMove={(event) => {
                    if (inline) event.preventDefault();
                }}
                onPointerLeave={(event) => {
                    if (inline && open) event.preventDefault();
                }}
            >
                <Icon name="globe" />
                {tx("Language")}
                <span className="vq-locale-badge">
                    {language.toUpperCase()}
                    <Icon name={`locale-${language}`} />
                </span>
            </DropdownMenu.SubTrigger>
            {inline ? (
                open && <div className="vq-language-inline">{choices}</div>
            ) : (
                <DropdownMenu.Portal>{choices}</DropdownMenu.Portal>
            )}
        </DropdownMenu.Sub>
    );
}

/**
 * The sidebar account menu hands off focus to the selected route.
 */
function UserMenu({ collapsed, onLogout }: { collapsed: boolean; onLogout: () => void }) {
    useAppLocale();
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const unreadDescription = useId();
    const { user } = useContext(Auth);
    const { snapshot } = useInbox();
    const { dark, toggle } = useThemePreference();
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const leaving = useRef(false);
    const unreadCount = snapshot?.unreadCount ?? 0;
    if (!user) return null;
    return (
        <div className="vq-sidebar-footer">
            {unreadCount > 0 && (
                <span id={unreadDescription} className="vq-visually-hidden" role="status">
                    {tx("Unread notifications: {{count}}", { count: unreadCount })}
                </span>
            )}
            <DropdownMenu.Root
                open={open}
                onOpenChange={(next) => {
                    // A later navigation intent must override all old menu refocusing; only reopening the menu can reset
                    // it, and a stale callback must not consume the marker.
                    if (next) leaving.current = false;
                    setOpen(next);
                }}
                modal={false}
            >
                <DropdownMenu.Trigger
                    ref={trigger}
                    className="vq-user-trigger"
                    aria-describedby={unreadCount > 0 ? unreadDescription : undefined}
                >
                    <Avatar name={user.displayName} size={collapsed ? 16 : 32} />
                    <span className="vq-user-name">{user.displayName}</span>
                    {unreadCount > 0 && <span className="vq-notification-dot" aria-hidden="true" />}
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                    <DropdownMenu.Content
                        className="vq-menu vq-profile-menu"
                        data-collapsed={collapsed || undefined}
                        side="top"
                        sideOffset={10}
                        collisionPadding={8}
                        onKeyDown={(event) => {
                            // After the submenu closes, the handoff listened for at the root layer may span the next
                            // keypress; only re-take an unhandled exit key that originates from the current menu.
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
                        align={collapsed ? "start" : "center"}
                        onCloseAutoFocus={(event) => {
                            // An old menu's unmount refocus may arrive after a new menu for the same entry is committed;
                            // at that point do not pull focus from the new option back to the trigger and close the new
                            // menu.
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
                                void navigate("/account");
                            }}
                        >
                            <Icon name="settings" />
                            {tx("Account settings")}
                        </DropdownMenu.Item>
                        <DropdownMenu.Item
                            className="vq-menu-item vq-menu-notifications"
                            aria-describedby={unreadCount > 0 ? unreadDescription : undefined}
                            onSelect={() => {
                                leaving.current = pathname !== "/notifications";
                                void navigate("/notifications");
                            }}
                        >
                            <Icon name="bell" />
                            {tx("Notifications")}
                            {unreadCount > 0 && <span className="vq-notification-dot" aria-hidden="true" />}
                        </DropdownMenu.Item>
                        <DropdownMenu.CheckboxItem className="vq-menu-item" checked={dark} onCheckedChange={toggle}>
                            <Icon name={dark ? "sun" : "moon"} />
                            {tx("Dark mode")}
                            <DropdownMenu.ItemIndicator className="vq-menu-theme-indicator">
                                <Icon name="check" />
                            </DropdownMenu.ItemIndicator>
                        </DropdownMenu.CheckboxItem>
                        <LanguageMenu />
                        <DropdownMenu.Separator className="vq-menu-separator" />
                        <DropdownMenu.Item className="vq-menu-item vq-sign-out" onSelect={onLogout}>
                            <Icon name="logout" />
                            {tx("Sign out")}
                        </DropdownMenu.Item>
                    </DropdownMenu.Content>
                </DropdownMenu.Portal>
            </DropdownMenu.Root>
        </div>
    );
}

/*
 * The authenticated top bar groups workspace controls at the left and keeps the Test Agent at its right edge.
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
            {user && <WorkspaceControls visible />}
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
                        <div className="vq-content-inner">
                            <PageBreadcrumb />
                            {children}
                        </div>
                    </main>
                </div>
            </div>
        </SheetLayoutProvider>
    );
}
