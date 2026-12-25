import { lazy, Suspense, type ComponentProps } from "react";
import type { SourceEditor as Editor, SourceDiff as Diff } from "./MonacoSourceEditor";
import { tx, useAppLocale } from "../i18n/locale";
import { Spinner } from "./Spinner";
import "./source-editor.css";

const MonacoEditor = lazy(() => import("./MonacoSourceEditor").then((editor) => ({ default: editor.SourceEditor })));
const MonacoDiff = lazy(() => import("./MonacoSourceEditor").then((editor) => ({ default: editor.SourceDiff })));

function SourceLoading({ compact = false }: { compact?: boolean }) {
    useAppLocale();
    return (
        <div className={compact ? "vq-monaco vq-monaco-compact" : "vq-monaco"} aria-busy="true">
            <Spinner label={tx("正在加载 / Loading…")} size={compact ? "compact" : undefined} />
        </div>
    );
}

/**
 * Load the editor and its language registrations only when a source control is rendered.
 */
export function SourceEditor(props: ComponentProps<typeof Editor>) {
    return (
        <Suspense fallback={<SourceLoading compact={props.compact} />}>
            <MonacoEditor {...props} />
        </Suspense>
    );
}

export function SourceDiff(props: ComponentProps<typeof Diff>) {
    return (
        <Suspense fallback={<SourceLoading />}>
            <MonacoDiff {...props} />
        </Suspense>
    );
}
