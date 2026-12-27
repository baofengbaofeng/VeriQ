/**
 * Monaco read-only/editable wrapper and Diff for JSON source mode and read-only viewing of published generated TS.
 * The language mode is passed in via props.
 * No code is executed here; large files are limited by the caller to avoid blocking the UI thread.
 */

import { useEffect, useId, useLayoutEffect, useRef, type FocusEventHandler, type ReactNode } from "react";
import { tx, useAppLocale } from "../i18n/locale";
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
import "monaco-editor/languages/definitions/javascript/register";
import "monaco-editor/languages/definitions/python/register";
import "monaco-editor/languages/definitions/yaml/register";
import "monaco-editor/languages/definitions/html/register";
import "monaco-editor/languages/definitions/xml/register";
import "monaco-editor/languages/definitions/markdown/register";
import "monaco-editor/language/typescript/monaco.contribution";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import JsonWorker from "monaco-editor/language/json/json.worker?worker";
import TsWorker from "monaco-editor/language/typescript/ts.worker?worker";

const sourceFontSize = 12;

(self as typeof self & { MonacoEnvironment: monaco.Environment }).MonacoEnvironment = {
    getWorker: (_moduleId: string, label: string) =>
        label === "json"
            ? new JsonWorker()
            : ["typescript", "javascript"].includes(label)
              ? new TsWorker()
              : new EditorWorker(),
};
/**
 * Web and desktop share the document theme. Update Monaco's theme service without replacing the
 * model being edited, the cursor, or the undo stack.
 */
function useDocumentTheme() {
    useEffect(() => {
        const root = document.documentElement;
        const synchronize = () => monaco.editor.setTheme(root.dataset.theme === "dark" ? "vs-dark" : "vs");
        synchronize();
        const observer = new MutationObserver(synchronize);
        observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
        return () => observer.disconnect();
    }, []);
}

/**
 * The source area only modifies the current editor's Tab focus context, preserving other instances' preferences; the
 * next entry into the source after keyboard focus leaves restores indentation.
 */
function bindSourceTabNavigation(editor: monaco.editor.IStandaloneCodeEditor) {
    const tabMovesFocus = editor.createContextKey<boolean>("editorTabMovesFocus", true);
    let released = false;
    const synchronize = () =>
        tabMovesFocus.set(editor.getOption(monaco.editor.EditorOption.readOnly) || released || !editor.hasTextFocus());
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
            keybindingContext: "editorTextFocus && !editorReadonly",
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
        tabMovesFocus.reset();
    };
}

/**
 * Draft source and read-only generated results share a controlled editor, with the language specified by the caller;
 * the model is independent of UI theming and is released on component unmount.
 * A caller providing bottom actions keeps passing the same layout during editing, so the source host and actions
 * occupy separate areas within the border.
 */
export function SourceEditor({
    value,
    onChange,
    id,
    onFocus,
    "aria-describedby": fieldHint,
    "aria-invalid": invalid,
    language = "json",
    wordWrap = "on",
    readOnly = false,
    label = "JSON source",
    automaticTabNavigation = false,
    compact = false,
    sourceLineNumbers,
    selectLineOnDoubleClick = false,
    footer,
}: {
    value: string;
    onChange?: (value: string) => void;
    id?: string;
    onFocus?: FocusEventHandler<HTMLFieldSetElement>;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean;
    language?: string;
    wordWrap?: "on" | "off";
    readOnly?: boolean;
    label?: string;
    automaticTabNavigation?: boolean;
    compact?: boolean;
    sourceLineNumbers?: readonly (number | undefined)[] | false;
    selectLineOnDoubleClick?: boolean;
    footer?: ReactNode;
}) {
    useAppLocale();
    useDocumentTheme();
    const helpId = useId();
    const describedBy = [fieldHint, automaticTabNavigation && readOnly ? undefined : helpId].filter(Boolean).join(" ");
    const localizedLabel = tx(label);
    const labelRef = useRef(localizedLabel);
    labelRef.current = localizedLabel;
    const readOnlyRef = useRef(readOnly);
    readOnlyRef.current = readOnly;
    const host = useRef<HTMLDivElement>(null),
        instance = useRef<monaco.editor.IStandaloneCodeEditor>(),
        change = useRef(onChange),
        latestValue = useRef(value);
    change.current = onChange;
    /**
     * Changing text or the accessible label keeps the model and undo stack. External text and locale changes
     * are applied by the sync effects below.
     */
    latestValue.current = value;
    useEffect(() => {
        const container = host.current;
        if (!container) return;
        const model = monaco.editor.createModel(latestValue.current, language);
        const editor = monaco.editor.create(container, {
            fontSize: sourceFontSize,
            model,
            readOnly: readOnlyRef.current,
            automaticLayout: true,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            ariaLabel: labelRef.current,
            tabSize: 2,
            tabFocusMode: automaticTabNavigation,
            wordWrap,
            ...((compact || sourceLineNumbers !== undefined) && {
                lineNumbers: sourceLineNumbers
                    ? (index: number) => {
                          const number = sourceLineNumbers[index - 1];
                          return Number.isSafeInteger(number) ? String(number) : "";
                      }
                    : "off",
                lineNumbersMinChars: sourceLineNumbers
                    ? sourceLineNumbers.reduce<number>(
                          (width, line) => Math.max(width, String(line ?? "").length + 1),
                          3,
                      )
                    : 1,
                folding: false,
                lineDecorationsWidth: sourceLineNumbers ? 12 : 8,
                renderLineHighlight: "none",
                padding: { top: 8, bottom: 8 },
            }),
        });
        instance.current = editor;
        const selectLine =
            selectLineOnDoubleClick &&
            editor.onMouseUp(({ event, target }) => {
                if (event.detail !== 2 || event.browserEvent.button !== 0 || !target.position) return;
                if (
                    target.type !== monaco.editor.MouseTargetType.CONTENT_TEXT &&
                    target.type !== monaco.editor.MouseTargetType.CONTENT_EMPTY
                )
                    return;
                const line = target.position.lineNumber;
                editor.setSelection(new monaco.Range(line, 1, line, model.getLineMaxColumn(line)));
            });
        const unbindTabNavigation = automaticTabNavigation ? bindSourceTabNavigation(editor) : undefined;
        const subscription = editor.onDidChangeModelContent((event) => {
            if (!event.isFlush) change.current?.(editor.getValue());
        });
        const resizeToContent = () => {
            container.style.blockSize = `${editor.getContentHeight()}px`;
        };
        const contentSize = compact ? editor.onDidContentSizeChange(resizeToContent) : undefined;
        if (compact) resizeToContent();
        return () => {
            if (selectLine) selectLine.dispose();
            contentSize?.dispose();
            container.style.removeProperty("block-size");
            unbindTabNavigation?.();
            subscription.dispose();
            editor.dispose();
            model.dispose();
            instance.current = undefined;
        };
    }, [language, automaticTabNavigation, compact, wordWrap, sourceLineNumbers, selectLineOnDoubleClick]);
    useEffect(() => {
        instance.current?.updateOptions({ readOnly });
    }, [readOnly]);
    useEffect(() => {
        instance.current?.updateOptions({ ariaLabel: localizedLabel });
    }, [localizedLabel]);
    // Synchronize external replacements during commit. A passive effect can run after the next
    // keystroke and overwrite newer model text, which also clears Monaco's undo stack.
    useLayoutEffect(() => {
        if (instance.current && instance.current.getValue() !== value) instance.current.setValue(value);
    }, [value]);
    const editorHost = <div className={compact ? "vq-monaco vq-monaco-compact" : "vq-monaco"} ref={host} />;
    return (
        <fieldset
            id={id}
            className="vq-monaco-field"
            aria-describedby={describedBy || undefined}
            aria-invalid={invalid}
            onFocus={onFocus}
        >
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
export function SourceDiff({ original, modified }: { original: string; modified: string }) {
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
        // Keep both models alive while the worker computes differences across rapid changes.
        const left = monaco.editor.createModel("", "json"),
            right = monaco.editor.createModel("", "json");
        const editor = monaco.editor.createDiffEditor(container, {
            fontSize: sourceFontSize,
            readOnly: true,
            automaticLayout: true,
            renderSideBySide: false,
            minimap: { enabled: false },
            ariaLabel: labelRef.current,
            originalEditable: false,
        });
        instance.current = editor;
        editor.setModel({ original: left, modified: right });
        return () => {
            editor.dispose();
            left.dispose();
            right.dispose();
            instance.current = undefined;
        };
    }, []);
    useEffect(() => {
        const models = instance.current?.getModel();
        if (!models) return;
        if (models.original.getValue() !== original) models.original.setValue(original);
        if (models.modified.getValue() !== modified) models.modified.setValue(modified);
    }, [original, modified]);
    useEffect(() => {
        instance.current?.updateOptions({ ariaLabel: localizedLabel });
    }, [localizedLabel]);
    return <div className="vq-monaco" ref={host} />;
}
