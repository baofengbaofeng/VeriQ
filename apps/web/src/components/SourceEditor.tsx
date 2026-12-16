import { lazy, Suspense, type ComponentProps } from "react";
import type { SourceEditor as Editor, SourceDiff as Diff } from "./MonacoSourceEditor";
import "./source-editor.css";

const MonacoEditor = lazy(() => import("./MonacoSourceEditor").then((editor) => ({ default: editor.SourceEditor })));
const MonacoDiff = lazy(() => import("./MonacoSourceEditor").then((editor) => ({ default: editor.SourceDiff })));

/**
 * Load the editor and its language registrations only when a source control is rendered.
 */
export function SourceEditor(props: ComponentProps<typeof Editor>) {
    const hostClass = props.compact ? "vq-monaco vq-monaco-compact" : "vq-monaco";
    return (
        <Suspense fallback={<div className={hostClass} aria-busy="true" />}>
            <MonacoEditor {...props} />
        </Suspense>
    );
}

export function SourceDiff(props: ComponentProps<typeof Diff>) {
    return (
        <Suspense fallback={<div className="vq-monaco" aria-busy="true" />}>
            <MonacoDiff {...props} />
        </Suspense>
    );
}
