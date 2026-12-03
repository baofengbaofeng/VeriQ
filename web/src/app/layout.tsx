import { resourcePageAt } from "../features/resources/resource-routes";
/**
 * App shell: after sign-in the left column is a full-height sidebar, and the right column's sticky header groups
 * workspace, theme, notifications, and account actions while the content area scrolls independently. Guests have no
 * sidebar; the header's horizontal brand mark serves as the entry instead, and all copy is displayed monolingually
 * through tx, re-rendering when the current language changes.
 */

import {
    useContext,
    useEffect,
    useLayoutEffect,
    useId,
    useRef,
    useState,
    type MouseEvent,
    type ReactNode,
} from "react";
import { Link, matchPath, NavLink, useLocation, useNavigate } from "react-router-dom";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Avatar } from "../components";
import { Auth } from "../features/accounts/auth-context";
import { tx, useAppLocale } from "../i18n/locale";
import { LanguageDropdown } from "../i18n/locale-ui";
import { WorkspaceControls } from "../features/workspaces/WorkspaceControls";
import { AgentSheet } from "./agent-forms/AgentSheet";
import { useInbox } from "../features/notifications/InboxProvider";
import { NotificationBell } from "../features/notifications/NotificationBell";
import { catalogDetailRoute, catalogListPath } from "../features/resources/catalog/catalog-routes";
import { datasetDetailRoute, datasetListPath } from "../features/resources/datasets/dataset-routes";
import { ThemeToggle } from "./theme-toggle";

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
        { path: "/resources/element-catalogs", label: "Element catalogs" },
        { path: datasetListPath, label: "Datasets" },
        { path: "/resources/fixtures", label: "Fixtures" },
        { path: "/resources/assertion", label: "Assertion" },
        { path: "/resources/environments", label: "Environments", breadcrumbLabel: "Execution environments" },
        { path: "/resources/flows", label: "Flows" },
        { path: "/resources/cases", label: "Cases" },
        { path: "/resources/suites", label: "Suites" },
        { path: "/ai", label: "AI" },
    ],
};
const execution: MenuGroup = {
    icon: "execution",
    label: "执行",
    items: [
        { path: "/execution-plans", label: "Plans" },
        { path: "/runtimes", label: "Runtimes" },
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
    ["/agent", [{ label: "Test Agent" }]],
    ["/reports", [{ label: "Reports" }]],
    ["/reports/audit", [{ label: "Reports", to: "/reports" }, { label: "Operation audit" }]],
    ["/notifications", [{ label: "Notifications" }]],
    ["/invitations/accept", [{ label: "Accept Workspace invitation" }]],
    ["/login", [{ label: "Sign in to VeriQ" }]],
    ["/setup", [{ label: "Set up VeriQ" }]],
    ["/reset", [{ label: "Reset your password" }]],
    ["/reset/confirm", [{ label: "Reset your password", to: "/reset" }, { label: "Choose a new password" }]],
    ...[authoring, execution, administration].flatMap((group) =>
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
export function PageBreadcrumb({ currentLabel }: { currentLabel?: string }) {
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
    return (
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
}

/**
 * When a deep link is opened directly or the browser navigates forward and back, the group containing the target
 * expands with the route; a manual collapse affects only the current group.
 */
function SidebarGroup({
    group,
    open,
    onSelect,
    onToggle,
}: {
    group: MenuGroup;
    open: boolean;
    onSelect: (event: MouseEvent<HTMLAnchorElement>) => void;
    onToggle: () => void;
}) {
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
                    <NavLink className="vq-nav-sub" key={item.path} to={item.path} onClick={onSelect}>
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
/*
 * After sign-in the sidebar occupies the full height of the left column, and the top brand area switches between the
 * horizontal logo and the square icon as it collapses; on narrow screens the button, together with the navigation,
 * leaves the keyboard order after closing, while the desktop keeps each group's independent expansion state and the
 * accordion logic continues to expand the branch under the current route.
 */
function Sidebar({ collapsed }: { collapsed: boolean }) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { pathname } = useLocation();
    const [openedAt, setOpenedAt] = useState<string | null>(null);
    const [collapsedGroups, setCollapsedGroups] = useState<MenuGroup[]>([]);
    const menuTrigger = useRef<HTMLButtonElement>(null);
    const open = openedAt === pathname;
    useEffect(() => {
        setOpenedAt((path) => (path === pathname ? path : null));
        setCollapsedGroups((groups) => revealCurrentGroup(groups, pathname));
    }, [pathname]);
    // The same path does not trigger heading focus, so when closing navigation on a narrow screen, hand focus to the
    // menu button that is still in the layout; desktop links keep their original focus.
    const close = (event: MouseEvent<HTMLAnchorElement>) => {
        setOpenedAt(null);
        const trigger = menuTrigger.current;
        if (open && event.currentTarget.pathname === pathname && trigger?.getClientRects().length) {
            trigger.focus({ preventScroll: true });
        }
    };
    const toggleMenu = () => {
        if (!open) setCollapsedGroups((groups) => revealCurrentGroup(groups, pathname));
        setOpenedAt(open ? null : pathname);
    };
    const renderGroup = (group: MenuGroup) => (
        <SidebarGroup
            group={group}
            open={!collapsedGroups.includes(group)}
            onSelect={close}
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
            <button
                ref={menuTrigger}
                type="button"
                className="vq-mobile-menu"
                aria-controls="vq-navigation"
                aria-expanded={open}
                onClick={toggleMenu}
            >
                <Icon name="menu" />
                {tx("Menu")}
            </button>
            <nav className="vq-nav" id="vq-navigation" aria-label={tx("Main navigation")}>
                <span className="vq-nav-group-label">{tx("Menu")}</span>
                {renderGroup(authoring)}
                {renderGroup(execution)}
                <NavLink className="vq-nav-item" to="/reports" aria-label={tx("Reports")} onClick={close}>
                    <Icon name="reports" />
                    <span>{tx("Reports")}</span>
                </NavLink>
                {user?.systemAdmin && renderGroup(administration)}
            </nav>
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
 * The login menu provides language radio items and account actions in a Portal; the keyboard context and focus
 * restoration are owned by Radix's menu primitives.
 */
function UserMenu({ onLogout }: { onLogout: () => void }) {
    useAppLocale();
    const [open, setOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const { user } = useContext(Auth);
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const leaving = useRef(false);
    if (!user) return null;
    return (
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
            <DropdownMenu.Trigger ref={trigger} className="vq-user-trigger">
                <Avatar name={user.displayName} size={32} fontSize={13} />
                <span className="vq-user-name">{user.displayName}</span>
                <Icon name="account-chevron" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
                <DropdownMenu.Content
                    className="vq-menu vq-profile-menu"
                    sideOffset={6}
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
                    align="end"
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
                    <LanguageMenu />
                    <DropdownMenu.Separator className="vq-menu-separator" />
                    <DropdownMenu.Item className="vq-menu-item vq-sign-out" onSelect={onLogout}>
                        <Icon name="logout" />
                        {tx("Sign out")}
                    </DropdownMenu.Item>
                </DropdownMenu.Content>
            </DropdownMenu.Portal>
        </DropdownMenu.Root>
    );
}

/*
 * The top bar occupies only the right column: after sign-in the hamburger button at the left end collapses the
 * sidebar, the middle keeps the workspace switcher, and the right end holds theme, notifications, and account actions
 * in order; guests have no sidebar, so the left end instead shows the horizontal brand mark, and language selection
 * stays directly exposed in the tools area to avoid leading guests to an unavailable account menu.
 * On narrow screens a "more" button collapses the right-side tool group, the workspace switcher stays always visible,
 * and once expanded the tool group takes a full row to avoid horizontal overflow.
 */
function Header({
    collapsed,
    onToggleCollapse,
    onLogout,
}: {
    collapsed: boolean;
    onToggleCollapse: () => void;
    onLogout: () => void;
}) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { agentTarget, clearAgentTarget } = useInbox();
    const [breakpoint] = useState(() => window.matchMedia("(max-width: 1024px)"));
    const [compact, setCompact] = useState(breakpoint.matches);
    const [expanded, setExpanded] = useState(false);
    const toolsId = useId();
    const more = useRef<HTMLButtonElement>(null);
    const actions = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const synchronize = () => setCompact(breakpoint.matches);
        breakpoint.addEventListener("change", synchronize);
        return () => breakpoint.removeEventListener("change", synchronize);
    }, [breakpoint]);
    // Wide screens always show the tool group inline; clearing the temporary expanded state when leaving the compact
    // layout means a re-narrowed window still starts collapsed.
    useEffect(() => {
        if (!compact) setExpanded(false);
    }, [compact]);
    const collapsible = Boolean(user) && compact;
    const toolsVisible = !collapsible || expanded;
    function toggleTools() {
        setExpanded(!expanded);
    }
    return (
        <header className="vq-header">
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
            {user && <AgentSheet target={agentTarget} clearTarget={clearAgentTarget} />}
            {collapsible && (
                <button
                    ref={more}
                    type="button"
                    className="vq-header-more"
                    aria-label={tx("Toggle application menu")}
                    aria-controls={toolsId}
                    aria-expanded={expanded}
                    onClick={toggleTools}
                >
                    <Icon name="horizontal-dots" />
                </button>
            )}
            <div ref={actions} className="vq-header-tools" id={toolsId} hidden={!toolsVisible}>
                <ThemeToggle />
                {user ? (
                    <>
                        <NotificationBell />
                        <UserMenu onLogout={onLogout} />
                    </>
                ) : (
                    <LanguageDropdown />
                )}
            </div>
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
    return (
        <div className="vq-shell">
            {user ? <Sidebar collapsed={collapsed} /> : null}
            <div className="vq-main">
                <Header collapsed={collapsed} onToggleCollapse={() => setCollapsed(!collapsed)} onLogout={onLogout} />
                <main id="main-content" className="vq-content" tabIndex={-1}>
                    <div className="vq-content-inner">
                        <PageBreadcrumb />
                        {children}
                    </div>
                </main>
            </div>
        </div>
    );
}
