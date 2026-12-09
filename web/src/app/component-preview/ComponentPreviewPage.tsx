import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button } from "../../components";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { SheetLayoutProvider } from "../../components/sheet-layout";
import { tx, useAppLocale } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import logoLight from "../../../../assets/branding/verifyquality-logo-light.svg";
import logoDark from "../../../../assets/branding/verifyquality-logo-dark.svg";
import { ThemeToggle } from "../theme-toggle";
import { PageBreadcrumb } from "../layout";
import { originalSource } from "./ControlExamples";
import { getPreviewSelection, previewGroups, previewSidebar, type PreviewLeaf } from "./preview-catalog";
import { usePreviewCopy } from "./copy";
import "./component-preview.css";

export const componentPreviewPath = "/component-preview";

function PreviewLanguageButtons() {
    const { language, setLanguage } = useAppLocale();
    return (
        <fieldset aria-label={tx("Language")} className="vq-preview-languages">
            {(
                [
                    ["zh", "中文"],
                    ["en", "English"],
                ] as const
            ).map(([locale, label]) => (
                <Button
                    key={locale}
                    size="regular"
                    tone="secondary"
                    aria-pressed={language === locale}
                    onClick={() => setLanguage(locale)}
                >
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#locale-${locale}`} />
                    </svg>
                    {label}
                </Button>
            ))}
        </fieldset>
    );
}

function PreviewNumberLink({ id }: { id: string }) {
    const t = usePreviewCopy();
    const [result, setResult] = useState<"copied" | "copyFailed">();
    const timer = useRef<number>();
    useEffect(() => () => window.clearTimeout(timer.current), []);

    async function copy(event: MouseEvent<HTMLAnchorElement>) {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        window.clearTimeout(timer.current);
        try {
            await navigator.clipboard.writeText(id);
            setResult("copied");
            timer.current = window.setTimeout(() => setResult(undefined), 1800);
        } catch {
            setResult("copyFailed");
        }
    }

    return (
        <>
            <Link to={`#${id}`} title={t("copyNumber")} className="vq-preview-component-id" onClick={copy}>
                {id}
            </Link>
            <span role="status" className="vq-preview-copy-status">
                {result && t(result)}
            </span>
        </>
    );
}

function PreviewTabs({ selected }: { selected: ReturnType<typeof getPreviewSelection> }) {
    const t = usePreviewCopy();
    const navigate = useNavigate();
    const [source, setSource] = useState(originalSource);
    // Keep interacted-with examples mounted so switching tabs preserves drafts and sample selections.
    const [visited, setVisited] = useState(() => new Set([selected.leaf]));
    useEffect(() => {
        setVisited((previous) => (previous.has(selected.leaf) ? previous : new Set(previous).add(selected.leaf)));
    }, [selected.leaf]);

    function activate(id: string) {
        if (selected.leaf !== id && selected.primary !== id) navigate({ hash: id });
    }

    function examples(leaf: PreviewLeaf) {
        if (leaf.id !== selected.leaf && !visited.has(leaf.id)) return null;
        return (
            <div className="vq-preview-stack">
                {leaf.examples.map(({ id, label, Demo }) => (
                    <section key={id} id={id} className="vq-preview-example" aria-labelledby={`${id}-title`}>
                        <div className="vq-preview-example-heading">
                            <h2 id={`${id}-title`}>{t(label)}</h2>
                            <PreviewNumberLink id={id} />
                        </div>
                        <Demo active={leaf.id === selected.leaf} source={source} setSource={setSource} />
                    </section>
                ))}
            </div>
        );
    }

    return (
        <div className="vq-preview-section panel">
            {previewGroups.map((group) => {
                const prefix = `preview-${group.id}`;
                return (
                    <div key={group.id} hidden={selected.group !== group.id}>
                        <SettingsTabList
                            tabs={group.tabs.map(({ id, label, icon }) => ({ id, label: t(label), icon }))}
                            selected={selected.group === group.id ? selected.primary : group.tabs[0].id}
                            activate={activate}
                            prefix={prefix}
                            label={t("componentCategories")}
                            className="vq-settings-tabs vq-preview-primary-tabs"
                        />
                        {group.tabs.map((tab) => (
                            <SettingsPanel key={tab.id} tab={tab.id} prefix={prefix} selected={selected.primary}>
                                {"children" in tab ? (
                                    <div className="vq-preview-subtabs">
                                        <SettingsTabList
                                            tabs={tab.children.map(({ id, label }) => ({ id, label: t(label) }))}
                                            selected={selected.primary === tab.id ? selected.leaf : tab.children[0].id}
                                            activate={activate}
                                            prefix={tab.id}
                                            label={t("tableTypes")}
                                            variant="default"
                                        />
                                        <div className="vq-preview-subpanels">
                                            {tab.children.map((leaf) => (
                                                <SettingsPanel
                                                    key={leaf.id}
                                                    tab={leaf.id}
                                                    prefix={tab.id}
                                                    selected={selected.leaf}
                                                >
                                                    {examples(leaf)}
                                                </SettingsPanel>
                                            ))}
                                        </div>
                                    </div>
                                ) : (
                                    examples(tab)
                                )}
                            </SettingsPanel>
                        ))}
                    </div>
                );
            })}
        </div>
    );
}

export function ComponentPreviewPage() {
    const t = usePreviewCopy();
    const title = t("title");
    const body = useRef<HTMLElement>(null);
    const header = useRef<HTMLElement>(null);
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const { hash, state } = useLocation();
    const selected = getPreviewSelection(hash);
    useEffect(() => {
        if (selected.fragment.startsWith("VQ-C")) {
            document.getElementById(selected.fragment)?.scrollIntoView({ block: "nearest" });
        } else {
            window.scrollTo({ top: 0 });
        }
        if (state?.focusPreview === true) {
            document.getElementById(`preview-${selected.group}-${selected.primary}-panel`)?.focus();
        }
    }, [selected.fragment, selected.group, selected.primary, state]);
    useEffect(() => {
        const previous = document.title;
        document.title = `${title} · VeriQ`;
        return () => {
            document.title = previous;
        };
    }, [title]);
    return (
        <QueryClientProvider client={client}>
            <SheetLayoutProvider body={body} header={header}>
                <div className="vq-shell vq-preview">
                    <aside className="vq-sidebar vq-preview-sidebar">
                        <div className="vq-sidebar-header">
                            <Link className="vq-sidebar-brand" to="/" aria-label={t("home")} title={t("home")}>
                                <img className="vq-brand-light" src={logoLight} alt="" />
                                <img className="vq-brand-dark" src={logoDark} alt="" />
                            </Link>
                        </div>
                        <nav className="vq-nav vq-preview-nav" aria-label={t("navigation")}>
                            {previewSidebar.map(({ id, label, icon, sidebarLabel }) => (
                                <Link
                                    key={id}
                                    className="vq-nav-item"
                                    to={`#${id}`}
                                    aria-current={id === selected.sidebar ? "location" : undefined}
                                >
                                    <svg className="vq-nav-icon" aria-hidden="true" width="16" height="16">
                                        <use href={`${icons}#${icon}`} />
                                    </svg>
                                    <span>{t(sidebarLabel ?? label)}</span>
                                </Link>
                            ))}
                        </nav>
                    </aside>
                    <div className="vq-main">
                        <header className="vq-header vq-preview-header" ref={header}>
                            <h1>{title}</h1>
                            <div className="vq-header-tools">
                                <ThemeToggle />
                                <PreviewLanguageButtons />
                            </div>
                        </header>
                        <main
                            id="main-content"
                            className="vq-content vq-preview-main vq-sheet-layout-body"
                            ref={body}
                            tabIndex={-1}
                        >
                            <div className="vq-content-inner">
                                <PageBreadcrumb />
                                <p className="vq-preview-context">{t("context")}</p>
                                <PreviewTabs selected={selected} />
                            </div>
                        </main>
                    </div>
                </div>
            </SheetLayoutProvider>
        </QueryClientProvider>
    );
}
