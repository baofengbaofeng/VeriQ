import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DialogActions } from "@veriq/ui";
import type { components } from "@veriq/contracts/openapi";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { Button } from "../../components";
import { IconButton } from "../../components/Button";
import { FormDialog } from "../../components/FormDialog";
import { SourceEditor } from "../../components/SourceEditor";
import { useOperationFeedback } from "../../components/operation-feedback";
import { tx } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import { ApiError, request } from "../../transport/api";
import { useRequestLifetime } from "../../transport/request-lifetime";

type Revision = components["schemas"]["RequirementDocumentDTO"];

export function originalLocations(source: Revision["source"]) {
    if (source?.lines) return source.lines.map(({ line, text }) => `${line}  ${text}`).join("\n");
    return (source?.worksheets ?? [])
        .map(({ sheet, rows }) =>
            [
                sheet,
                ...rows.map((row) =>
                    Object.entries(row)
                        .map(([cell, value]) => `${cell}  ${value}`)
                        .join("  |  "),
                ),
            ].join("\n"),
        )
        .join("\n\n");
}

function markdownFragment(text: string) {
    const html = marked.parse(text, { async: false });
    return DOMPurify.sanitize(html, {
        ALLOWED_TAGS: [
            "p",
            "br",
            "hr",
            "em",
            "strong",
            "del",
            "a",
            "blockquote",
            "ul",
            "ol",
            "li",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "code",
            "pre",
            "table",
            "thead",
            "tbody",
            "tr",
            "th",
            "td",
        ],
        ALLOWED_ATTR: ["href", "start", "align"],
        ALLOW_ARIA_ATTR: false,
        ALLOW_DATA_ATTR: false,
        RETURN_DOM_FRAGMENT: true,
    });
}

function DocumentMarkdown({ text, title }: { text: string; title: string }) {
    const container = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const fragment = markdownFragment(text);
        const first = fragment.firstElementChild;
        // The parser prefixes the document with its title. Leave the editable source intact.
        if (first?.matches("h1, p:has(> strong:only-child)") && first.textContent?.trim() === title.trim()) {
            first.remove();
        }
        container.current?.replaceChildren(fragment);
    }, [text, title]);
    return <div ref={container} className="vq-requirement-markdown" />;
}

/**
 * Keep source metadata in the full document and display table values as plain text in the excerpt.
 */
function requirementPreview(markdown: string, title: string, filenames: readonly string[]) {
    const fragment = markdownFragment(markdown);
    const blocks: string[] = [];
    for (const heading of fragment.querySelectorAll("h2")) {
        if (/^(?:需求来源|Requirement sources)$/iu.test(heading.textContent?.trim() ?? "")) {
            const index = heading.nextElementSibling;
            if (index?.matches("ol, ul")) index.remove();
            heading.remove();
        }
    }
    for (const element of Array.from(fragment.children)) {
        const value = element.textContent?.trim() ?? "";
        if (!value) continue;
        if (element.matches("h1") && value === title) continue;
        if (element.matches("h1, h2, p") && filenames.includes(value.replace(/^\d+\.\s+/u, ""))) continue;
        if (element.matches("p") && element.childNodes.length === 1 && element.firstElementChild?.matches("strong")) {
            if (
                /^文件 \d+\s/u.test(value) ||
                (element.nextElementSibling?.matches("blockquote") &&
                    /^(?:L\d+|Line \d+|.+![A-Z]+\d+)(?:$| · )/u.test(value))
            )
                continue;
        }
        if (
            element.matches("h2") &&
            /^(范围与前置条件|业务规则|验收场景与预期结果|测试数据|边界与异常|其他来源内容)$/u.test(value)
        )
            continue;
        if (element.matches("blockquote") && value.replace(/^#{1,6}\s+/u, "") === title) continue;
        for (const br of element.querySelectorAll("br")) br.replaceWith("\n");
        for (const row of element.querySelectorAll("tr")) {
            row.replaceWith(Array.from(row.cells, (cell) => cell.textContent?.trim()).join(" · ") + "\n");
        }
        blocks.push(element.textContent?.trim() ?? "");
    }
    const characters = Array.from(blocks.join("\n\n"));
    return characters.length > 500 ? characters.slice(0, 500).join("").trimEnd() + "…" : characters.join("");
}

export function RequirementBody({
    revision,
    path,
    writable,
    signal,
    updated,
    refresh,
}: {
    revision: Revision;
    path: string;
    writable: boolean;
    signal?: AbortSignal;
    updated: (revision: Revision) => void;
    refresh: () => Promise<void>;
}) {
    const [open, setOpen] = useState(false);
    const fullTextTrigger = useRef<HTMLButtonElement>(null);
    const [draft, setDraft] = useState<{ text: string; base: number }>();
    const [busy, setBusy] = useState(false);
    const [conflict, setConflict] = useState(false);
    const limitHintId = useId();
    const title = revision.title ?? revision.sourceName;
    const scoped = useRequestLifetime(signal)?.signal;
    const { showPending } = useOperationFeedback();
    const body = revision.markdown ?? originalLocations(revision.source);
    const preview = useMemo(
        () => requirementPreview(body, title, revision.originals?.map((item) => item.name) ?? [revision.sourceName]),
        [body, title, revision.sourceName, revision.originals],
    );
    const tooLong = !!draft && draft.text.length > 65_536 && Array.from(draft.text).length > 65_536;
    const editRevision = revision.editRevision;
    const stale = draft !== undefined && (conflict || editRevision !== draft.base);

    function close() {
        setOpen(false);
        setDraft(undefined);
        setConflict(false);
    }

    async function save(trigger: HTMLButtonElement) {
        if (!scoped || scoped.aborted || busy || !writable || !draft?.text.trim() || stale || tooLong) return;
        setBusy(true);
        const feedback = showPending(tx("Save requirement text"), { trigger, onClose: () => {}, dismissible: false });
        const dismiss = () => feedback.dismiss();
        scoped.addEventListener("abort", dismiss, { once: true });
        try {
            const result = await request<Revision>(
                path,
                "PATCH",
                { markdown: draft.text, expectedRevision: draft.base },
                scoped,
            );
            scoped.throwIfAborted();
            updated(result);
            setDraft(undefined);
            feedback.complete("success", tx("Requirement text saved."));
        } catch (error) {
            if (scoped.aborted) return;
            const changed = error instanceof ApiError && error.status === 409;
            if (changed) {
                setConflict(true);
                void refresh().catch(() => {});
            }
            feedback.complete(
                "failure",
                changed
                    ? tx("The requirement text changed. Review the latest version before saving.")
                    : error instanceof Error
                      ? error.message
                      : tx("Unable to complete the request. Try again."),
            );
        } finally {
            scoped.removeEventListener("abort", dismiss);
            if (!scoped.aborted) setBusy(false);
        }
    }

    return (
        <>
            <p className="vq-requirement-excerpt">
                <span>{preview}</span>
                <IconButton
                    ref={fullTextTrigger}
                    tone="ghost"
                    aria-label={tx("View full text")}
                    tooltip={tx("View full text")}
                    onClick={() => setOpen(true)}
                >
                    <svg aria-hidden="true" width="16" height="16">
                        <use href={`${icons}#view`} />
                    </svg>
                </IconButton>
            </p>
            <FormDialog
                open={open}
                onOpenChange={(next) => {
                    if (!next) close();
                }}
                onAfterClose={() => fullTextTrigger.current?.focus({ preventScroll: true })}
                size="wide"
                className="vq-requirement-dialog"
                title={title}
                description={tx("Full requirement text")}
                busy={busy}
            >
                {draft && writable ? (
                    <>
                        <div className="vq-requirement-edit">
                            <SourceEditor
                                label="Requirement Markdown"
                                language="markdown"
                                value={draft.text}
                                readOnly={busy}
                                automaticTabNavigation
                                aria-invalid={tooLong}
                                aria-describedby={tooLong ? limitHintId : undefined}
                                onChange={(text) => setDraft({ ...draft, text })}
                            />
                            {tooLong && (
                                <p id={limitHintId} role="alert">
                                    {tx("Requirement text cannot exceed 65,536 characters.")}
                                </p>
                            )}
                            {stale && (
                                <section>
                                    <h3>{tx("Latest saved text")}</h3>
                                    <DocumentMarkdown text={body} title={title} />
                                    <p>{tx("Compare your draft with the latest text before continuing.")}</p>
                                    {editRevision === draft.base && (
                                        <Button tone="secondary" onClick={() => void refresh().catch(() => {})}>
                                            {tx("Reload latest text")}
                                        </Button>
                                    )}
                                    <Button
                                        tone="secondary"
                                        disabled={editRevision === draft.base || editRevision == null}
                                        onClick={() => {
                                            if (editRevision != null) setDraft({ ...draft, base: editRevision });
                                            setConflict(false);
                                        }}
                                    >
                                        {tx("Keep draft against this version")}
                                    </Button>
                                </section>
                            )}
                        </div>
                        <DialogActions>
                            <Button
                                tone="secondary"
                                disabled={busy}
                                onClick={() => {
                                    setDraft(undefined);
                                    setConflict(false);
                                }}
                            >
                                {tx("Cancel")}
                            </Button>
                            <Button
                                disabled={busy || stale || tooLong || !draft.text.trim()}
                                onClick={(e) => void save(e.currentTarget)}
                            >
                                {tx("Save")}
                            </Button>
                        </DialogActions>
                    </>
                ) : (
                    <>
                        <DocumentMarkdown text={body} title={title} />
                        {writable && editRevision != null && (
                            <DialogActions>
                                <Button tone="secondary" onClick={() => setDraft({ text: body, base: editRevision })}>
                                    {tx("Edit")}
                                </Button>
                            </DialogActions>
                        )}
                    </>
                )}
            </FormDialog>
        </>
    );
}
