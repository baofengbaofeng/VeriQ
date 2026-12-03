import { resourcePageAt } from "../features/resources/resource-routes";
/**
 * 应用外壳：登录后左列为全高侧栏，右列 sticky 头部集中工作区、主题、通知与账户操作，内容区独立滚动。访客没有侧栏，
 * 改由头部横向品牌标识承担入口；所有文案经 tx 单语展示，跟随当前语言切换而重渲染。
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
 * 菜单图标沿用 TailAdmin 的轮廓和当前文字颜色；链接或按钮的可读名称始终来自其文本。
 */
function Icon({ name }: { name: string }) {
    return (
        <svg className="vq-nav-icon" aria-hidden="true" width="16" height="16">
            <use href={`${adminIcons}#${name}`} />
        </svg>
    );
}

/**
 * 沿用 TailAdmin 的单链接及子菜单数据结构，以稳定标识保存展开偏好；翻译只在渲染时解析。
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
 * 路径说明复用侧栏项目的文案，侧栏分组没有独立页面所以仅展示文字；独立入口和可返回的上级使用已有路由。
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
 * 控制台和访客页共用图标路径。只读取路由路径，邀请或重置的令牌和页面筛选条件不进入链接与显示文本。
 * 独立的加载和故障页显式覆盖当前项，首页重定向期间只展示一个首页项。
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
 * 直接打开深层链接或浏览器前进后退时，目标所在分组随路由展开；手动折叠只影响当前分组。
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
 * 导航和重开菜单都按路由自身的匹配规则展开当前路径所属分组，保留用户对其他分组的折叠选择。
 */
function revealCurrentGroup(groups: MenuGroup[], pathname: string) {
    return groups.filter((group) => !group.items.some((item) => matchPath({ path: item.path, end: false }, pathname)));
}
/*
 * 侧栏在登录后占据左列全高，顶部品牌区随折叠在横版标识与方形图标之间切换；窄屏按钮连同导航在关闭后退出键盘顺序，
 * 桌面保留各分组的独立展开状态，手风琴逻辑继续按当前路由展开所属分支。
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
    // 同一路径不会触发标题聚焦，窄屏关闭导航时把焦点交给仍在布局中的菜单按钮，桌面链接保持原焦点。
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
 * 语言子菜单沿用当前页面的翻译实例，选择后由根菜单自然关闭；按 Escape 只退回上一级，让键盘焦点停在语言入口。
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
 * 登录菜单在 Portal 中提供语言单选项和账户操作，键盘上下文与焦点恢复由 Radix 的菜单原语持有。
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
                // 后来的导航意图必须覆盖所有旧菜单回焦，只有再次打开菜单才能重置，不能由旧回调消费标识。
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
                        // 子菜单关闭后，根层监听的交接可能跨越下一次按键；只补接发自当前菜单且尚未处理的退出键。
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
                        // 旧菜单卸载回焦可能晚于同一入口的新菜单提交，此时不能把新选项焦点拉回触发器并关闭新菜单。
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
 * 顶部栏只占据右列：登录后左端汉堡按钮折叠侧栏，中段保留工作区切换，右端依次放置主题、通知与账户操作；访客没有侧栏，
 * 左端改显横向品牌标识，语言选择仍直接暴露在工具区，避免把访客引向不可用的账户菜单。
 * 窄屏保留一个“更多”按钮收起右侧工具组，工作区切换始终可见，展开后工具组独占一行，避免横向溢出。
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
    // 宽屏始终内联显示工具组，离开紧凑布局时清除临时展开状态，再次缩窄窗口后仍从收起状态开始。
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
 * 应用外壳组成横向两列：登录后左列渲染全高侧栏，右列固定头部并承载内容；访客只保留右列，主区仍保留 main-content
 * 锚点供跳转链接聚焦，折叠状态由头部按钮在本地维护并同时驱动侧栏宽度与按钮的展开语义。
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
