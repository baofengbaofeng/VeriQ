import { useEffect, useRef, useState, type ComponentProps } from "react";
import { TableSearch, TablePagination } from "../../components/table-view";
import { Field, FileInput, Input } from "../../components";
import { ErrorState } from "../../components/ErrorState";
import { TableFilters } from "../../components/TableFilters";
import { Notice } from "../../components/ui";
import { usePreviewCopy } from "./copy";
import { useSampleState } from "./preview-state";

export function FailureExample() {
    const t = usePreviewCopy();
    const [done, setDone] = useState(false);
    const result = useRef<HTMLParagraphElement>(null);
    useEffect(() => {
        if (done) result.current?.focus();
    }, [done]);
    return done ? (
        <p ref={result} role="status" tabIndex={-1}>
            {t("completed")}
        </p>
    ) : (
        <ErrorState error={new Error(t("queryError"))} retry={() => setDone(true)} />
    );
}

export function NoticeExample() {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    return state === "error" ? <Notice error={t("failed")} /> : <Notice message={t("completed")} />;
}

// Native file picker captions follow the browser UI language, even inside a translated frame.
function PreviewFileInput(props: ComponentProps<typeof FileInput>) {
    const t = usePreviewCopy();
    const [names, setNames] = useState<string[]>([]);
    return (
        <span className="vq-preview-file">
            <FileInput
                {...props}
                multiple
                onChange={(event) => setNames(Array.from(event.target.files ?? [], (file) => file.name))}
            />
            <span aria-hidden="true">
                <span>{t("chooseFiles")}</span>
                <span>{names.length ? names.join(", ") : t("noFile")}</span>
            </span>
        </span>
    );
}

export function FileExample() {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    return (
        <Field
            label={t("fileInput")}
            invalid={state === "invalid"}
            hint={state === "invalid" ? t("invalidFile") : undefined}
        >
            <PreviewFileInput disabled={state === "disabled"} />
        </Field>
    );
}

export function FilterExample() {
    const t = usePreviewCopy();
    const [value, setValue] = useState("");
    const { state, reset } = useSampleState();
    return (
        <div className="vq-preview-stack">
            <div className="vq-preview-controls">
                <TableFilters
                    filters={[
                        {
                            label: t("status"),
                            value,
                            choices: [
                                ["", t("all")],
                                ["ready", t("ready")],
                                ["paused", t("paused")],
                            ],
                            onChange: setValue,
                        },
                    ]}
                    onReset={() => {
                        setValue("");
                        reset();
                    }}
                />
            </div>
            {state === "empty" && <p role="status">{t("noMatch")}</p>}
        </div>
    );
}

export function PaginationExample({ transparent = false }: { transparent?: boolean }) {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    const [page, setPage] = useState(1);
    const single = state === "single";
    return (
        <TablePagination
            label={t(transparent ? "plainPagination" : "pagination")}
            busy={state === "busy"}
            transparent={transparent}
            view={{ page: single ? 1 : page, pageCount: single ? 1 : 7, setPage }}
        />
    );
}
export function SearchExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    const [value, setValue] = useState("");
    return (
        <div>
            <TableSearch label={t("search")} value={value} onChange={setValue} />
            {state === "empty" && <p role="status">{t("empty")}</p>}
        </div>
    );
}
export function FieldExample() {
    const { state } = useSampleState();
    const t = usePreviewCopy();
    const invalid = state === "invalid";
    return (
        <Field
            label={t("name")}
            required
            invalid={invalid}
            hint={invalid ? t("invalidName") : undefined}
            longHint={invalid ? undefined : t("nameHint")}
        >
            <Input required placeholder={t("person")} disabled={state === "disabled"} />
        </Field>
    );
}
