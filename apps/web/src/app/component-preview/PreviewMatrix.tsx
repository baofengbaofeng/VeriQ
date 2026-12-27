import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useState } from "react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { Button } from "../../components/Button";
import { SampleState, type PreviewState } from "./preview-state";
import { Spinner } from "../../components/Spinner";
import { AppLocaleProvider } from "../../i18n/locale-ui";
import { appI18n, PersistAppLocale, tx, useAppLocale } from "../../i18n/locale";
import { useOriginalSource } from "./ControlExamples";
import { usePreviewCopy } from "./copy";
import { getPreviewSelection, type PreviewExample } from "./preview-catalog";
import icons from "../../styles/admin-icons.svg?no-inline";

/**
 * Keep drafts local to a single sample environment, including across the editor and diff tabs.
 */
function Samples({ example, state, reset }: { example: PreviewExample; state: PreviewState; reset: () => void }) {
    const { language } = useAppLocale();
    const originalSource = useOriginalSource();
    const [drafts, setDrafts] = useState<Partial<Record<typeof language, string>>>({});
    const source = drafts[language] ?? originalSource;
    const setSource = (value: string) => setDrafts((current) => ({ ...current, [language]: value }));
    const [visited, setVisited] = useState([example]);
    // Catalog modules can be replaced during development. The stable reference, not object identity, owns the sample.
    const current = visited.find((item) => item.id === example.id);
    if (current !== example)
        setVisited([...visited.filter((item) => !item.library && item.id !== example.id), example]);
    return (
        <div className="vq-preview-samples">
            {visited.map(({ id, Demo }) => (
                <div key={id} hidden={id !== example.id} data-number={id} className="vq-preview-demo">
                    <SampleState.Provider value={{ state: id === example.id ? state : "normal", reset }}>
                        <Demo active={id === example.id} source={source} setSource={setSource} />
                    </SampleState.Provider>
                </div>
            ))}
        </div>
    );
}

/**
 * The page itself hosts the current preference so drawers can resize the actual layout. The other three
 * documents isolate global theme selectors, portaled UI and Monaco's document-wide theme service.
 */
export function PreviewMatrix({ example, dark }: { example: PreviewExample; dark: boolean }) {
    const t = usePreviewCopy();
    const { language } = useAppLocale();
    const [selection, setSelection] = useState<{ id: string; state: PreviewState }>();
    if (selection && selection.id !== example.id) setSelection(undefined);
    const state = selection?.id === example.id ? selection.state : "normal";
    const reset = useCallback(() => setSelection(undefined), []);
    useLayoutEffect(() => {
        document.addEventListener("preview-reset", reset);
        return () => document.removeEventListener("preview-reset", reset);
    }, [reset]);
    const options: { key: PreviewState; label: string }[] = [{ key: "normal", label: t("normal") }];
    for (const option of example.states ?? []) {
        options.push({
            key: option,
            label: t(option === "empty" ? "emptyData" : option === "disabled" ? "unavailable" : option),
        });
    }
    example.fixtures?.forEach((labels, index) => {
        options.push({ key: `sample-${index + 1}`, label: labels[language === "zh" ? 0 : 1] });
    });
    const theme = dark ? "dark" : "light";
    const opposite = dark ? "light" : "dark";
    const alternate = language === "zh" ? "en" : "zh";
    const variants = [
        { slot: "current", locale: language, mode: theme },
        { slot: "theme", locale: language, mode: opposite },
        { slot: "language", locale: alternate, mode: theme },
        { slot: "both", locale: alternate, mode: opposite },
    ] as const;
    return (
        <>
            {options.length > 1 && (
                <fieldset className="vq-preview-states" aria-label={t("previewState")}>
                    <span aria-hidden="true">{t("previewState")}</span>
                    {options.map(({ key: option, label }) => (
                        <Button
                            key={option}
                            tone="ghost"
                            aria-pressed={state === option}
                            onClick={() => setSelection({ id: example.id, state: option })}
                        >
                            {label}
                        </Button>
                    ))}
                </fieldset>
            )}
            <div className="vq-preview-matrix" data-wide={example.id === "VQ-C008" || undefined}>
                {variants.map(({ slot, locale, mode }) => {
                    const label = (locale === "zh" ? "中文" : "English") + " · " + t(mode);
                    return (
                        <section
                            key={slot}
                            className="vq-preview-tile"
                            data-mode={mode}
                            data-locale={locale}
                            aria-label={label}
                        >
                            <div className="vq-preview-caption">
                                <svg aria-hidden="true" width="15" height="15">
                                    <use href={`${icons}#${mode === "dark" ? "moon" : "sun"}`} />
                                </svg>
                                {label}
                            </div>
                            {slot === "current" ? (
                                <Samples example={example} state={state} reset={reset} />
                            ) : (
                                <>
                                    <Spinner className="vq-preview-initial" label={tx("Loading page")} />
                                    <iframe
                                        title={`${t(example.label)} · ${label}`}
                                        src="/component-preview"
                                        data-preview={example.id}
                                        data-state={state}
                                        data-language={locale}
                                        data-mode={mode}
                                    />
                                </>
                            )}
                        </section>
                    );
                })}
            </div>
        </>
    );
}

function readSample(frame: Element) {
    const language = frame.getAttribute("data-language") === "zh" ? "zh" : "en";
    const mode = frame.getAttribute("data-mode") === "dark" ? "dark" : "light";
    const root = document.documentElement;
    root.dataset.theme = mode;
    root.style.colorScheme = mode;
    root.lang = language === "zh" ? "zh-CN" : "en";
    if (appI18n.language !== language) void appI18n.changeLanguage(language);
    const example = getPreviewSelection(`#${frame.getAttribute("data-preview")}`).example;
    const selection = frame.getAttribute("data-state");
    const state: PreviewState =
        example.states?.find((option) => option === selection) ??
        example.fixtures?.map((_, i) => `sample-${i + 1}` as const).find((option) => option === selection) ??
        "normal";
    return { example, state };
}

function SampleDocument({ frame }: { frame: Element }) {
    const [sample, setExample] = useState(() => readSample(frame));
    const location = useLocation();
    useLayoutEffect(() => {
        if (location.hash) window.parent.location.hash = location.hash;
    }, [location]);
    useLayoutEffect(() => {
        const settings = new MutationObserver(() => setExample(readSample(frame)));
        settings.observe(frame, {
            attributes: true,
            attributeFilter: ["data-preview", "data-language", "data-mode", "data-state"],
        });
        const sizing = new ResizeObserver(([entry]) => {
            frame.setAttribute("height", String(Math.ceil(entry.contentRect.height)));
        });
        sizing.observe(document.getElementById("root") ?? document.body);
        // Give portaled dialogs a viewport, while the surrounding card keeps its place in the comparison.
        const overlays = new MutationObserver(() => {
            frame.toggleAttribute("data-modal", !!document.querySelector('[role="dialog"], [role="alertdialog"]'));
        });
        overlays.observe(document.body, { childList: true });
        return () => {
            settings.disconnect();
            sizing.disconnect();
            overlays.disconnect();
        };
    }, [frame]);
    return <Samples {...sample} reset={() => frame.dispatchEvent(new Event("preview-reset", { bubbles: true }))} />;
}

export function PreviewFrame({ frame }: { frame: Element }) {
    const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    return (
        <PersistAppLocale.Provider value={false}>
            <AppLocaleProvider>
                <QueryClientProvider client={client}>
                    <MemoryRouter>
                        <SampleDocument frame={frame} />
                    </MemoryRouter>
                </QueryClientProvider>
            </AppLocaleProvider>
        </PersistAppLocale.Provider>
    );
}
