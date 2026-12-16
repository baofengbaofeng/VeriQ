import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Button, Tooltip } from "../../components";
import { NavigationGroup } from "../../components/NavigationGroup";
import { NavigationIcon } from "../../components/NavigationIcon";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { SheetLayoutProvider } from "../../components/sheet-layout";
import { tx, useAppLocale } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import logoLight from "../../../../../assets/branding/verifyquality-logo-light.svg";
import logoDark from "../../../../../assets/branding/verifyquality-logo-dark.svg";
import { ThemeToggle } from "../theme-toggle";
import { useApplicationTitle } from "../application-title";
import { PageBreadcrumb } from "../layout";
import { PreviewFrame, PreviewMatrix } from "./PreviewMatrix";
import { definitions } from "./definitions";
import { getPreviewSelection, previewChapters } from "./preview-catalog";
import { usePreviewCopy } from "./copy";
import "./component-preview.css";

export default function ComponentPreview({ frame }: { frame?: Element }) {
    return frame ? <PreviewFrame frame={frame} /> : <ComponentPreviewPage />;
}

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
            <Tooltip content={t("copyNumber")}>
                <Link to={`#${id}`} className="vq-preview-component-id" onClick={copy}>
                    {id}
                </Link>
            </Tooltip>
            <span role="status" className="vq-preview-copy-status">
                {result && t(result)}
            </span>
        </>
    );
}

type Selection = ReturnType<typeof getPreviewSelection>;

function PreviewBreadcrumb({ selected }: { selected: Selection }) {
    const t = usePreviewCopy();
    const { group, category, example } = selected;
    const name = t(example.label);
    const categoryName = t(category.label);
    return (
        <PageBreadcrumb
            descendants={[
                { label: t(group.chapter ?? "web") },
                { label: t(group.label) },
                ...(categoryName === name ? [] : [{ label: categoryName, to: `#${category.id}` }]),
                { label: name },
            ]}
        />
    );
}

function PreviewContent({ selected, dark }: { selected: Selection; dark: boolean }) {
    const t = usePreviewCopy();
    const { language } = useAppLocale();
    const navigate = useNavigate();
    const { category, leaf, example } = selected;
    const children = "children" in category ? category.children : undefined;
    const variants = children ?? leaf.examples;
    const variantId = children ? leaf.id : example.id;
    const notes = definitions[example.id][language];

    function activate(id: string) {
        if (id !== variantId) navigate({ hash: id });
    }

    return (
        <div className="vq-preview-section panel" id={`preview-${category.id}`}>
            {variants.length > 1 && (
                <SettingsTabList
                    tabs={variants.map(({ id, label }) => ({ id, label: t(label) }))}
                    selected={variantId}
                    activate={activate}
                    prefix={category.id}
                    label={t(children ? "tableTypes" : "variants")}
                    variant="default"
                />
            )}
            {variants
                .filter(({ id }) => id !== variantId)
                .map(({ id }) => (
                    <SettingsPanel key={id} tab={id} prefix={category.id} selected={variantId}>
                        {null}
                    </SettingsPanel>
                ))}
            <div
                {...(variants.length > 1
                    ? {
                          role: "tabpanel",
                          id: `${category.id}-${variantId}-panel`,
                          "aria-labelledby": `${category.id}-${variantId}-tab`,
                      }
                    : {})}
            >
                <section
                    id={example.id}
                    tabIndex={-1}
                    className="vq-preview-example"
                    aria-labelledby="preview-example-name"
                >
                    <div className="vq-preview-example-heading">
                        <h2 id="preview-example-name">{t(example.label)}</h2>
                        <PreviewNumberLink key={example.id} id={example.id} />
                    </div>
                    <dl className="vq-preview-notes">
                        {(["purpose", "behavior", "style", "alignment", "states"] as const).map((key, index) => (
                            <div key={key}>
                                <dt>{t(key)}</dt>
                                <dd>{notes[index]}</dd>
                            </div>
                        ))}
                    </dl>
                    <PreviewMatrix example={example} dark={dark} />
                </section>
            </div>
        </div>
    );
}

function PreviewNavigation({ selected }: { selected: Selection }) {
    const t = usePreviewCopy();
    const nav = useRef<HTMLElement>(null);
    const [open, setOpen] = useState<string | null>(selected.group.id);
    useEffect(() => {
        setOpen(selected.group.id);
    }, [selected]);
    useEffect(() => {
        if (open === selected.group.id) {
            nav.current
                ?.querySelector('[aria-current="location"]')
                ?.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
    }, [open, selected]);
    return (
        <nav ref={nav} className="vq-nav vq-preview-nav" aria-label={t("navigation")}>
            {previewChapters.map(({ chapter, groups }) => (
                <section key={chapter} aria-labelledby={`chapter-${chapter}`}>
                    <h2 id={`chapter-${chapter}`}>{t(chapter)}</h2>
                    {groups.map((group) => (
                        <NavigationGroup
                            key={group.id}
                            icon={group.icon}
                            label={t(group.label)}
                            open={open === group.id}
                            current={selected.group === group}
                            onToggle={() => setOpen((current) => (current === group.id ? null : group.id))}
                        >
                            {group.categories.map((category) => (
                                <Link
                                    key={category.id}
                                    className="vq-nav-sub"
                                    to={`#${category.id}`}
                                    aria-current={category === selected.category ? "location" : undefined}
                                >
                                    <NavigationIcon name={category.icon} />
                                    <span>{t(category.label)}</span>
                                </Link>
                            ))}
                        </NavigationGroup>
                    ))}
                </section>
            ))}
        </nav>
    );
}

function ComponentPreviewPage() {
    useApplicationTitle();
    const t = usePreviewCopy();
    const title = t("title");
    const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark");
    const body = useRef<HTMLElement>(null);
    const header = useRef<HTMLElement>(null);
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const { hash, state } = useLocation();
    const selected = getPreviewSelection(hash);
    useEffect(() => {
        window.scrollTo({ top: 0 });
        if (state?.focusPreview === true) {
            document.getElementById(selected.example.id)?.focus({ preventScroll: true });
        }
    }, [selected, state]);
    return (
        <QueryClientProvider client={client}>
            <SheetLayoutProvider body={body} header={header}>
                <div className="vq-shell vq-preview">
                    <aside className="vq-sidebar vq-preview-sidebar">
                        <div className="vq-sidebar-header">
                            <Link className="vq-sidebar-brand" to="/" aria-label={t("home")}>
                                <img className="vq-brand-light" src={logoLight} alt="" />
                                <img className="vq-brand-dark" src={logoDark} alt="" />
                            </Link>
                        </div>
                        <PreviewNavigation selected={selected} />
                    </aside>
                    <div className="vq-main">
                        <header className="vq-header vq-preview-header" ref={header}>
                            <h1>{title}</h1>
                            <div className="vq-header-tools">
                                <ThemeToggle onChange={setDark} />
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
                                <PreviewBreadcrumb selected={selected} />
                                <PreviewContent selected={selected} dark={dark} />
                            </div>
                        </main>
                    </div>
                </div>
            </SheetLayoutProvider>
        </QueryClientProvider>
    );
}
