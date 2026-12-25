import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import { Spinner } from "../../components/Spinner";
import { Table, TableBody, TableStateCell, TableViewport } from "../../components/table-view";
import { useAppLocale } from "../../i18n/locale";
import { csvRecords, type CsvRecord } from "../../lib/csv";

const DocumentFrame = lazy(async () => ({
    default: (await import("../../components/attachments/DocumentFrame")).DocumentFrame,
}));

// Keep large and very wide files in the local spreadsheet worker instead of building an unbounded DOM.
function readPreview(text: string) {
    if (text.length > 256 * 1024) return "workbook";
    const rows: CsvRecord[] = [];
    let header: readonly string[] | undefined;
    let columns = 1;
    let invalid = false;
    for (const record of csvRecords(text.replace(/^\uFEFF/u, ""), () => {
        invalid = true;
    })) {
        columns = Math.max(columns, record.cells.length);
        if (columns > 256 || (rows.length + 2) * columns > 10000) return "workbook";
        if (!header) header = record.cells;
        else rows.push(record);
    }
    if (invalid) return "invalid";
    return { header, columns, rows };
}

type Props = { name: string; text: string; close: () => void };

export function SkillCsv({ name, text, close }: Props) {
    const zh = useAppLocale().language === "zh";
    const data = useMemo(() => readPreview(text), [text]);
    if (data === "workbook") return <CsvWorkbook name={name} text={text} close={close} zh={zh} />;
    if (data === "invalid")
        return (
            <>
                <p role="alert">{zh ? "CSV 格式有误，已显示原文" : "Invalid CSV. Showing the original text."}</p>
                <pre>{text}</pre>
            </>
        );
    const indices = Array.from({ length: data.columns }, (_, i) => i);
    return (
        <TableViewport className="vq-skill-csv">
            <Table appearance="standard" aria-label={name}>
                <thead>
                    <tr>
                        {indices.map((i) => (
                            <th key={i} scope="col">
                                {data.header?.[i]}
                            </th>
                        ))}
                    </tr>
                </thead>
                <TableBody columns={data.columns}>
                    {data.rows.length ? (
                        data.rows.map(({ line, cells }) => (
                            <tr key={line}>
                                {indices.map((i) => (
                                    <td key={i}>{cells[i]}</td>
                                ))}
                            </tr>
                        ))
                    ) : (
                        <tr>
                            <TableStateCell colSpan={data.columns}>{zh ? "暂无数据" : "No data"}</TableStateCell>
                        </tr>
                    )}
                </TableBody>
            </Table>
        </TableViewport>
    );
}

function CsvWorkbook({ name, text, close, zh }: Props & { zh: boolean }) {
    const file = useMemo(() => new File([text], name, { type: "text/csv" }), [text, name]);
    const [failed, setFailed] = useState(false);
    const fail = useCallback(() => setFailed(true), []);
    const dark = document.documentElement.dataset.theme === "dark";
    if (failed)
        return (
            <p role="alert">
                {zh ? "无法预览此 CSV 文件，请检查文件格式" : "Cannot preview this CSV file. Check its format."}
            </p>
        );
    return (
        <div className="vq-skill-csv vq-preview-body">
            <Suspense fallback={<Spinner className="vq-preview-center" label={zh ? "正在加载文件" : "Loading file"} />}>
                <DocumentFrame key={String(zh) + dark} file={file} zh={zh} dark={dark} fail={fail} close={close} />
            </Suspense>
        </div>
    );
}
