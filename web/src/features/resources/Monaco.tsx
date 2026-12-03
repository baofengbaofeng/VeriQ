/**
 * Monaco read-only/editable wrapper and Diff for JSON source mode and read-only viewing of published generated TS.
 * The language mode is passed in via props.
 * No code is executed here; large files are limited by the caller to avoid blocking the UI thread.
 */

import { useEffect, useId, useRef, type ReactNode } from "react";
import { tx, useAppLocale } from "../../i18n/locale";
/**
 * Monaco's slim editor entry does not register all feature services up front, yet asynchronous language-mode loading
 * may later enable them; import the official registration set before the first editor is created to prevent
 * unknown-service errors from offline chunk ordering.
 */
import "monaco-editor/features/register.all";
import * as monaco from "monaco-editor/editor";
import "monaco-editor/language/json/monaco.contribution";
/**
 * The TypeScript language service only subscribes to language-activation events and does not register the language
 * ID itself; also load the matching official language definitions so read-only generated source actually creates a
 * TypeScript model and starts the matching local language worker.
 */
import "monaco-editor/languages/definitions/typescript/register";
import "monaco-editor/language/typescript/monaco.contribution";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";
(self as typeof self & { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
    getWorker: (_moduleId: string, label: string) =>
        label === "json"
            ? new JsonWorker()
            : ["typescript", "javascript"].includes(label)
              ? new TsWorker()
              : new EditorWorker(),
};
/**
 * The shared editor updates colors in documents carrying the Web theme marker; it updates only Monaco's theme
 * service, preserving the model being edited, the cursor, and the undo stack.
 */
function useDocumentTheme() {
    useEffect(() => {
        const root = document.documentElement;
        if (!root.hasAttribute("data-veriq-web")) return;
        const synchronize = () => monaco.editor.setTheme(root.dataset.theme === "dark" ? "vs-dark" : "vs");
        synchronize();
        const observer = new MutationObserver(synchronize);
        observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
        return () => observer.disconnect();
    }, []);
}

/**
 * Monaco uses the editor font size for cursor and layout measurement. Read the page's font-size variable to update
 * existing instances while preserving the model, cursor position, and undo records.
 */
function bindEditorFontSize(editor: { updateOptions: (options: { fontSize: number }) => void }, base: number) {
    const root = document.documentElement;
    if (!root.hasAttribute("data-veriq-web")) return () => {};
    let previous = base;
    const synchronize = () => {
        const reduction = Number.parseFloat(getComputedStyle(root).getPropertyValue("--vq-font-reduction")) || 0;
        const fontSize = base - reduction;
        if (fontSize === previous) return;
        editor.updateOptions({ fontSize });
        previous = fontSize;
    };
    synchronize();
    window.addEventListener("resize", synchronize);
    return () => window.removeEventListener("resize", synchronize);
}

/**
 * The source area only modifies the current editor's Tab focus context, preserving other instances' preferences; the
 * next entry into the source after keyboard focus leaves restores indentation.
 */
function bindSourceTabNavigation(editor: monaco.editor.IStandaloneCodeEditor) {
    const tabMovesFocus = editor.createContextKey<boolean>("editorTabMovesFocus", true);
    let released = false;
    const synchronize = () => tabMovesFocus.set(released || !editor.hasTextFocus());
    const subscriptions = [
        editor.onDidFocusEditorText(() => {
            released = false;
            synchronize();
        }),
        editor.onDidBlurEditorText(synchronize),
        editor.onDidChangeConfiguration(synchronize),
        editor.addAction({
            id: "veriq.releaseSourceTab",
            label: tx("Move keyboard focus out of the source editor"),
            keybindingContext: "editorTextFocus",
            keybindings: [
                monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyM,
                monaco.KeyMod.WinCtrl | monaco.KeyMod.Shift | monaco.KeyCode.KeyM,
            ],
            run: () => {
                released = true;
                synchronize();
            },
        }),
    ];
    return () => {
        for (const subscription of subscriptions) subscription.dispose();
    };
}

/**
 * Draft source and read-only generated results share a controlled editor, with the language specified by the caller;
 * the model is independent of UI theming and is released on component unmount.
 * A caller providing bottom actions keeps passing the same layout during editing, so the source host and actions
 * occupy separate areas within the border.
 */
export function Monaco({
    value,
    onChange,
    language = "json",
    readOnly = false,
    label = "JSON source",
    automaticTabNavigation = false,
    footer,
}: {
    value: string;
    onChange?: (value: string) => void;
    language?: string;
    readOnly?: boolean;
    label?: string;
    automaticTabNavigation?: boolean;
    footer?: ReactNode;
}) {
    useAppLocale();
    useDocumentTheme();
    const helpId = useId();
    const describedBy = automaticTabNavigation && readOnly ? undefined : helpId;
    const localizedLabel = tx(label);
    const host = useRef<HTMLDivElement>(null),
        instance = useRef<monaco.editor.IStandaloneCodeEditor>(),
        change = useRef(onChange),
        latestValue = useRef(value);
    change.current = onChange;
    /**
     * The model is created only when language, read-only, or label changes; text and callbacks read the latest value
     * through refs updated on each render. Ordinary controlled input keeps reusing the same model and undo stack, and
     * external text changes are still handled by a separate sync effect.
     */
    latestValue.current = value;
    useEffect(() => {
        const container = host.current;
        if (!container) return;
        const model = monaco.editor.createModel(latestValue.current, language);
        const fontSize = 13;
        const editor = monaco.editor.create(container, {
            model,
            readOnly,
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            ariaLabel: tx(label),
            fontSize,
            tabSize: 2,
            tabFocusMode: automaticTabNavigation,
            wordWrap: "on",
        });
        instance.current = editor;
        const unbindFontSize = bindEditorFontSize(editor, fontSize);
        const unbindTabNavigation = automaticTabNavigation && !readOnly ? bindSourceTabNavigation(editor) : undefined;
        const subscription = editor.onDidChangeModelContent(() => change.current?.(editor.getValue()));
        return () => {
            unbindTabNavigation?.();
            unbindFontSize();
            subscription.dispose();
            editor.dispose();
            model.dispose();
            instance.current = undefined;
        };
    }, [language, readOnly, label, automaticTabNavigation]);
    // The UI language only updates the editor's existing accessible name and must not rebuild the model, clear the
    // undo stack, or change the user's selection; when the caller explicitly changes label, read-only, or code
    // language, the original full lifecycle behavior is still preserved.
    useEffect(() => {
        instance.current?.updateOptions({ ariaLabel: localizedLabel });
    }, [localizedLabel]);
    useEffect(() => {
        if (instance.current && instance.current.getValue() !== value) instance.current.setValue(value);
    }, [value]);
    const editorHost = <div className="vq-monaco" ref={host} />;
    return (
        <fieldset className="vq-monaco-field" aria-describedby={describedBy}>
            <legend className="vq-visually-hidden">{localizedLabel}</legend>
            {footer ? (
                <div className="vq-monaco-frame">
                    {editorHost}
                    {footer}
                </div>
            ) : (
                editorHost
            )}
            {automaticTabNavigation ? (
                !readOnly && (
                    <p id={helpId} className="vq-visually-hidden">
                        {tx("Press Ctrl+M (Control+Shift+M on macOS), then Tab to leave the source editor.")}
                    </p>
                )
            ) : (
                <>
                    <p id={helpId} className="vq-field-hint">
                        {tx(
                            "Use Ctrl+M (Control+Shift+M on macOS) to switch between editing with Tab and moving " +
                                "keyboard focus.",
                        )}
                    </p>
                    <button
                        type="button"
                        onClick={() => instance.current?.trigger("keyboard", "editor.action.toggleTabFocusMode", null)}
                    >
                        {tx("Toggle Tab key navigation")}
                    </button>
                </>
            )}
        </fieldset>
    );
}
/**
 * Shows original/modified text differences side by side for version content comparison; both sides are read-only
 * and horizontal scrolling is linked by default. Makes no network requests; the strings are already loaded by the
 * adapter.
 */
export function MonacoDiff({ original, modified }: { original: string; modified: string }) {
    useAppLocale();
    useDocumentTheme();
    const localizedLabel = tx("Version difference");
    const labelRef = useRef(localizedLabel);
    labelRef.current = localizedLabel;
    const host = useRef<HTMLDivElement>(null);
    const instance = useRef<monaco.editor.IStandaloneDiffEditor>();
    useEffect(() => {
        const container = host.current;
        if (!container) return;
        const left = monaco.editor.createModel(original, "json"),
            right = monaco.editor.createModel(modified, "json");
        const editor = monaco.editor.createDiffEditor(container, {
            readOnly: true,
            automaticLayout: true,
            renderSideBySide: false,
            minimap: { enabled: false },
            ariaLabel: labelRef.current,
            originalEditable: false,
        });
        instance.current = editor;
        editor.setModel({ original: left, modified: right });
        const unbindFontSize = bindEditorFontSize(editor, monaco.editor.EditorOptions.fontSize.defaultValue);
        return () => {
            unbindFontSize();
            editor.dispose();
            left.dispose();
            right.dispose();
            instance.current = undefined;
        };
    }, [original, modified]);
    useEffect(() => {
        instance.current?.updateOptions({ ariaLabel: localizedLabel });
    }, [localizedLabel]);
    return <div className="vq-monaco" ref={host} />;
}
