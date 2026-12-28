import { expiredChoiceSource, SourceControls, useSourcePage, useChoiceSource } from "./source-choices";
import { VersionPicker, usePinnedVersion } from "./VersionPicker";
import {
    DataTable,
    Spinner,
    Table,
    TableBody,
    TableStateCell,
    TableViewport,
    tx,
    useCollectionPage,
    useAppLocale,
    type ResourceAdapter,
} from "@veriq/web/desktop";
import { Button } from "@veriq/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { desktopErrorCode } from "../../../shared/desktop-errors";
import type { RecordingEvent } from "../../../shared/recording";
import { tableColumnKeys } from "./annotation-data";
import type { PublishedVersion } from "./workspace-data";

export type AnnotationActionEvent = Extract<RecordingEvent, { type: "annotation-action" }>;

interface Props {
    event: AnnotationActionEvent;
    workspaceId: string;
    adapter: ResourceAdapter;
    matrixId: string;
    busy: boolean;
    saveOptions(name: string, clientDraftId: string, trigger: HTMLButtonElement): void;
    bindColumn(version: PublishedVersion, column: string): void;
    cancel(): void;
}

const required = (
    <span className="field-required" aria-hidden="true">
        *
    </span>
);

function CapturePreview({ event }: { event: AnnotationActionEvent }) {
    const { language } = useAppLocale();
    const headers = useMemo(() => {
        if (!event.preview?.columns)
            return [
                { key: "label", name: language === "zh" ? "标签" : "Label" },
                { key: "value", name: language === "zh" ? "值" : "Value" },
            ];
        const { columns } = event.preview;
        return tableColumnKeys(columns).map((key, index) => ({ key, name: columns[index] ?? key }));
    }, [event.preview, language]);
    const page = useCollectionPage({
        sorting: { table: "captureRows", fields: { position: language === "zh" ? "原始顺序" : "Original order" } },
        queryKey: ["recording-preview", event.sessionId, event.id],
        gcTime: 0,
        queryFn: ({ pageParam }) => window.veriq.recordingPreview(event.sessionId, event.id, pageParam),
    });
    const label = language === "zh" ? "采集预览" : "Capture preview";
    const data = page.error ? undefined : page.data;
    const view = { ...page.view, rows: data?.items ?? [], filteredCount: data?.total ?? 0 };
    const failure = page.error && (
        <span className="recording-capture-retry">
            <span role="alert">
                {language === "zh" ? "无法加载采集预览" : "Could not load the capture preview"} (
                {desktopErrorCode(page.error)})
            </span>
            <Button
                tone="secondary"
                type="button"
                disabled={page.isFetching}
                onClick={(event) => {
                    event.currentTarget
                        .closest("details")
                        ?.querySelector<HTMLInputElement>('input[type="search"]')
                        ?.focus();
                    void page.refetch();
                }}
            >
                {language === "zh" ? "重试预览" : "Retry preview"}
            </Button>
        </span>
    );
    return (
        <details data-testid="recording-options-preview" open>
            <summary>
                {language === "zh" ? "数据预览" : "Preview"} · {event.preview?.count ?? 0}
            </summary>
            <DataTable
                label={label}
                searchLabel={language === "zh" ? "搜索数据" : "Search rows"}
                view={view}
                busy={page.isFetching}
            >
                <TableViewport>
                    <Table aria-label={label}>
                        <thead>
                            <tr>
                                {headers.map(({ key, name }) => (
                                    <th key={key} scope="col">
                                        {name}
                                        {event.preview?.columns && key !== name && ` · ${key}`}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <TableBody columns={Math.max(1, headers.length)} loading={page.isFetching && !view.rows.length}>
                            {view.rows.map(({ key, cells }) => (
                                <tr key={key}>
                                    {headers.map((header, i) => (
                                        <td key={header.key}>{cells[i]}</td>
                                    ))}
                                </tr>
                            ))}
                            {!view.rows.length && (
                                <tr>
                                    <TableStateCell colSpan={Math.max(1, headers.length)}>
                                        {failure ?? tx("No data")}
                                    </TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </details>
    );
}

export function AnnotationDataPanel({
    event,
    workspaceId,
    adapter,
    matrixId,
    busy,
    saveOptions,
    bindColumn,
    cancel,
}: Props) {
    const { language } = useAppLocale();
    const [versionId, setVersionId] = useState(matrixId);
    const detail = usePinnedVersion(adapter, workspaceId, event.action === "bindColumn" ? versionId : "");
    const version = detail.data;
    const source = useMemo(
        () =>
            version?.content.kind === "DATASET" && version.id === versionId
                ? { type: "columns" as const, versionId, document: version.content.document }
                : undefined,
        [version, versionId],
    );
    const context = useChoiceSource(workspaceId, source);
    const choices = useSourcePage(undefined, context.reader);
    const [selectionError, setSelectionError] = useState("");
    const [expiredReader, setExpiredReader] = useState<string>();
    const [checkingColumn, setCheckingColumn] = useState(false);
    const [column, setColumn] = useState("");
    const [name, setName] = useState("");
    const [createId] = useState(() => crypto.randomUUID());
    const [submitted, setSubmitted] = useState(false);
    const nameInput = useRef<HTMLInputElement>(null);
    const entered = useRef(false);
    const columnInput = useRef<HTMLSelectElement>(null);
    const retryColumns = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        if (entered.current || busy) return;
        entered.current = true;
        nameInput.current?.focus();
    }, [busy]);
    useEffect(() => {
        if (selectionError && !checkingColumn && !busy && document.activeElement === document.body)
            columnInput.current?.focus();
    }, [selectionError, checkingColumn, busy]);
    useEffect(() => {
        if (!expiredReader || checkingColumn || busy || document.activeElement !== document.body) return;
        if (context.error) retryColumns.current?.focus();
        else if (context.reader?.key && context.reader.key !== expiredReader) columnInput.current?.focus();
    }, [expiredReader, checkingColumn, busy, context.error, context.reader?.key]);
    const count = event.preview?.count ?? 0;
    async function applyColumn() {
        const reader = context.reader;
        if (!reader?.key || !version || !column || checkingColumn || reader.key === expiredReader) return;
        setCheckingColumn(true);
        setSelectionError("");
        try {
            await reader.select(version.id, column);
            setExpiredReader(undefined);
            bindColumn(version, column);
        } catch (error) {
            if (expiredChoiceSource(error) && reader.renew) {
                setExpiredReader(reader.key);
                reader.renew();
            } else setSelectionError(desktopErrorCode(error));
        } finally {
            setCheckingColumn(false);
        }
    }

    return (
        <section className="panel">
            <fieldset disabled={busy || checkingColumn}>
                {event.action !== "bindColumn" ? (
                    <>
                        <legend>{language === "zh" ? "保存为数据集" : "Save as dataset"}</legend>
                        <label>
                            {required}
                            {language === "zh" ? "数据集名称" : "Dataset name"}
                            <input
                                ref={nameInput}
                                data-testid="recording-options-name"
                                required
                                maxLength={160}
                                readOnly={submitted}
                                value={name}
                                onChange={(e) => setName(e.target.value)}
                            />
                        </label>
                        <CapturePreview event={event} />
                        <div className="header-actions">
                            <Button
                                data-testid="recording-options-save"
                                disabled={!name.trim() || !count}
                                onClick={(e) => {
                                    setSubmitted(true);
                                    saveOptions(name.trim(), createId, e.currentTarget);
                                }}
                            >
                                {language === "zh" ? "保存数据集草稿" : "Save dataset draft"}
                            </Button>
                            <Button tone="secondary" onClick={cancel}>
                                {language === "zh" ? "取消" : "Cancel"}
                            </Button>
                        </div>
                    </>
                ) : (
                    <>
                        <legend>
                            {language === "zh" ? "用数据列选择下拉选项" : "Select an option from a data column"}
                        </legend>
                        <VersionPicker
                            adapter={adapter}
                            workspaceId={workspaceId}
                            kind="DATASET"
                            value={versionId}
                            label={language === "zh" ? "已发布的数据集" : "Published dataset"}
                            testid="recording-bind-version"
                            required
                            onChange={(id) => {
                                setExpiredReader(undefined);
                                setSelectionError("");
                                setVersionId(id);
                                setColumn("");
                            }}
                        />
                        {source && choices.data?.total === 0 && (
                            <p role="status">
                                {language === "zh"
                                    ? "请选含文本列的静态数据集"
                                    : "Choose a static dataset with a text column."}
                            </p>
                        )}
                        <label>
                            {required}
                            {language === "zh" ? "选项值列" : "Option value column"}
                            <select
                                ref={columnInput}
                                data-testid="recording-bind-column"
                                required
                                disabled={!context.reader?.key}
                                value={column}
                                onChange={(e) => {
                                    setColumn(e.target.value);
                                    setSelectionError("");
                                }}
                            >
                                <option value="">{language === "zh" ? "选择列" : "Choose column"}</option>
                                {column && !(choices.data?.items ?? []).some((row) => row.id === column) && (
                                    <option value={column}>{column}</option>
                                )}
                                {(choices.data?.items ?? []).map(({ id: key }) => (
                                    <option key={key} value={key}>
                                        {key}
                                    </option>
                                ))}
                            </select>
                        </label>
                        {source && (
                            <SourceControls
                                page={choices}
                                label={language === "zh" ? "选项值列" : "Option value column"}
                            />
                        )}
                        {context.error && (
                            <Button ref={retryColumns} tone="secondary" type="button" onClick={context.retry}>
                                {language === "zh" ? "重试列查询" : "Retry columns"}
                            </Button>
                        )}
                        {expiredReader && context.reader?.key && context.reader.key !== expiredReader && (
                            <p role="status">
                                {language === "zh"
                                    ? "列已重新载入，请再次添加"
                                    : "Column choices reloaded. Add the selection again."}
                            </p>
                        )}
                        {expiredReader && !context.reader?.key && !context.error && (
                            <Spinner
                                size="compact"
                                label={
                                    language === "zh"
                                        ? "列选择已过期，正在重新载入"
                                        : "Column choices expired. Reloading."
                                }
                            />
                        )}
                        {selectionError && (
                            <p role="alert">
                                {language === "zh" ? "请核对所选列后重试" : "Check the column and try again"} (
                                {selectionError})
                            </p>
                        )}
                        <div className="header-actions">
                            <Button
                                data-testid="recording-bind-apply"
                                disabled={!context.reader?.key || !column || context.reader.key === expiredReader}
                                onClick={() => void applyColumn()}
                            >
                                {language === "zh" ? "添加选择步骤" : "Add selection step"}
                            </Button>
                            <Button tone="secondary" onClick={cancel}>
                                {language === "zh" ? "取消" : "Cancel"}
                            </Button>
                        </div>
                    </>
                )}
            </fieldset>
        </section>
    );
}
