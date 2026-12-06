import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Avatar, Button, Field, IconButton, Select, SelectItem, Tooltip } from "../../components";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { StatusTag } from "../../components/StatusTag";
import { Notice } from "../../components/ui";
import { LanguageDropdown } from "../../i18n/locale-ui";
import icons from "../../styles/admin-icons.svg?no-inline";
import logoLight from "../../../../assets/branding/verifyquality-logo-light.svg";
import logoDark from "../../../../assets/branding/verifyquality-logo-dark.svg";
import { ThemeToggle } from "../theme-toggle";
import { PageBreadcrumb } from "../layout";
import { SourceDiff, SourceEditor } from "../../components/SourceEditor";
import { SheetLayoutProvider } from "../../components/sheet-layout";
import { DialogExamples, DrawerExample } from "./OverlayExamples";
import { ExampleCombobox, TableExamples } from "./TableExamples";
import { type PreviewCopy, usePreviewCopy } from "./copy";
import "./component-preview.css";

export const componentPreviewPath = "/component-preview";

const sections = [
    ["dialogs", "design"],
    ["drawers", "chevron-right"],
    ["tables", "table"],
    ["status-labels", "check"],
    ["buttons", "execution"],
    ["controls", "settings"],
    ["source-editor", "code"],
] as const;
type PreviewSectionId = (typeof sections)[number][0];
const buttonStyles = [
    { label: "primary", tone: "primary" },
    { label: "secondary", tone: "secondary" },
    { label: "danger", tone: "danger" },
    { label: "ghost", tone: "ghost" },
] as const;

function PreviewSection({ section, children }: { section: PreviewSectionId; children: ReactNode }) {
    const t = usePreviewCopy();
    return (
        <section id={section} className="vq-preview-section panel" aria-labelledby={section + "-heading"}>
            <h2 id={section + "-heading"}>{t(section)}</h2>
            {children}
        </section>
    );
}

function currentSection(): PreviewSectionId {
    const fragment = window.location.hash.slice(1);
    return sections.find(([id]) => id === fragment)?.[0] ?? sections[0][0];
}

function ButtonExamples() {
    const t = usePreviewCopy();
    const [last, setLast] = useState<PreviewCopy>();
    return (
        <div className="vq-preview-stack">
            <div className="vq-preview-controls">
                {buttonStyles.map(({ label, tone }) => (
                    <Button key={label} tone={tone} size="regular" onClick={() => setLast(label)}>
                        {t(label)}
                    </Button>
                ))}
                <IconButton aria-label={t("icon")} title={t("icon")} onClick={() => setLast("icon")}>
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#settings`} />
                    </svg>
                </IconButton>
                <Button size="regular" disabled>
                    {t("disabled")}
                </Button>
            </div>
            {last && <Notice message={t("lastAction") + t(last)} />}
        </div>
    );
}

function StatusExamples() {
    const t = usePreviewCopy();
    const [ready, setReady] = useState(true);
    return (
        <div className="vq-preview-controls">
            <span aria-live="polite">
                <StatusTag tone={ready ? "success" : "warning"}>{t(ready ? "ready" : "paused")}</StatusTag>
            </span>
            <StatusTag tone="neutral">{t("neutral")}</StatusTag>
            <StatusTag tone="accent">{t("activeStatus")}</StatusTag>
            <StatusTag tone="warning">{t("warning")}</StatusTag>
            <StatusTag tone="danger">{t("failedStatus")}</StatusTag>
            <Button tone="secondary" onClick={() => setReady((current) => !current)}>
                {t("changeStatus")}
            </Button>
        </div>
    );
}

function SourceEditorExample() {
    const t = usePreviewCopy();
    const original = '{\n  "name": "Example",\n  "enabled": true\n}';
    const [value, setValue] = useState(original);
    const [comparing, setComparing] = useState(false);
    return (
        <>
            <SourceEditor value={value} onChange={setValue} automaticTabNavigation />
            <Button tone="secondary" aria-pressed={comparing} onClick={() => setComparing((current) => !current)}>
                {t("compareSource")}
            </Button>
            {comparing && <SourceDiff original={original} modified={value} />}
        </>
    );
}

function ControlExamples() {
    const t = usePreviewCopy();
    const selectId = useId();
    const tabId = useId();
    const [status, setStatus] = useState("ready");
    const [tab, setTab] = useState<"overview" | "details">("overview");
    return (
        <div className="vq-preview-stack">
            <div className="vq-preview-fields">
                <Field label={t("select")} htmlFor={selectId}>
                    <Select id={selectId} value={status} onValueChange={setStatus}>
                        <SelectItem value="ready">{t("ready")}</SelectItem>
                        <SelectItem value="paused">{t("paused")}</SelectItem>
                    </Select>
                </Field>
                <ExampleCombobox />
            </div>
            <SettingsTabList
                tabs={[
                    { id: "overview", label: t("overview") },
                    { id: "details", label: t("details") },
                ]}
                selected={tab}
                activate={setTab}
                prefix={tabId}
                label={t("tabs")}
                className="vq-settings-tabs"
            />
            <SettingsPanel prefix={tabId} selected={tab} tab="overview">
                {t("aboutOverview")}
            </SettingsPanel>
            <SettingsPanel prefix={tabId} selected={tab} tab="details">
                {t("aboutDetails")}
            </SettingsPanel>
            <div className="vq-preview-controls">
                <Avatar name="VeriQ" />
                <Tooltip content={t("helpHint")}>
                    <Button tone="secondary">{t("help")}</Button>
                </Tooltip>
            </div>
        </div>
    );
}

export function ComponentPreviewPage() {
    const t = usePreviewCopy();
    const title = t("title");
    const body = useRef<HTMLElement>(null);
    const header = useRef<HTMLElement>(null);
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const [selected, setSelected] = useState(currentSection);
    useEffect(() => {
        const sync = () => setSelected(currentSection());
        window.addEventListener("hashchange", sync);
        return () => window.removeEventListener("hashchange", sync);
    }, []);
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
                            {sections.map(([section, icon]) => (
                                <a
                                    key={section}
                                    className="vq-nav-item"
                                    href={`#${section}`}
                                    aria-current={section === selected ? "location" : undefined}
                                >
                                    <svg className="vq-nav-icon" aria-hidden="true" width="16" height="16">
                                        <use href={`${icons}#${icon}`} />
                                    </svg>
                                    <span>{t(section)}</span>
                                </a>
                            ))}
                        </nav>
                    </aside>
                    <div className="vq-main">
                        <header className="vq-header vq-preview-header" ref={header}>
                            <h1>{title}</h1>
                            <div className="vq-header-tools">
                                <ThemeToggle />
                                <LanguageDropdown />
                            </div>
                        </header>
                        <main
                            id="main-content"
                            className="vq-content vq-preview-main vq-sheet-layout-body"
                            ref={body}
                            tabIndex={-1}
                        >
                            <PageBreadcrumb />
                            <p className="vq-preview-context">{t("context")}</p>
                            <div className="vq-preview-sections">
                                <PreviewSection section="dialogs">
                                    <DialogExamples />
                                </PreviewSection>
                                <PreviewSection section="drawers">
                                    <DrawerExample />
                                </PreviewSection>
                                <PreviewSection section="tables">
                                    <TableExamples />
                                </PreviewSection>
                                <PreviewSection section="status-labels">
                                    <StatusExamples />
                                </PreviewSection>
                                <PreviewSection section="buttons">
                                    <ButtonExamples />
                                </PreviewSection>
                                <PreviewSection section="controls">
                                    <ControlExamples />
                                </PreviewSection>
                                <PreviewSection section="source-editor">
                                    <SourceEditorExample />
                                </PreviewSection>
                            </div>
                        </main>
                    </div>
                </div>
            </SheetLayoutProvider>
        </QueryClientProvider>
    );
}
