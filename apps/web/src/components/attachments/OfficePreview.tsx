import { useCallback, useEffect, useId, useState, type ComponentProps, type ReactNode } from "react";
import { AttachmentPreviewAction } from "@veriq/ui";
import { BookOpen, FileText } from "lucide-react";
import { IconButton } from "../Button";
import { SettingsPanel, SettingsTabList } from "../SettingsTabs";
import { Spinner } from "../Spinner";
import { Table, TableBody, TableViewport } from "../table-view";
import { tx } from "../../i18n/locale";
import { DocumentFrame } from "./DocumentFrame";
import "./office-preview.css";

type Props = ComponentProps<typeof DocumentFrame> & { part?: File };

function paragraph(node: Element) {
    return Array.from(node.getElementsByTagNameNS("*", "t"), (t) => t.textContent).join("");
}

function word(body: Element) {
    const rows = Array.from(body.children);
    if (rows.length > 10000) throw Error("Document limit");
    return (
        <article className="vq-office-paper">
            {Array.from(rows.entries(), ([i, block]) => {
                if (block.localName === "p") {
                    const style = block.getElementsByTagNameNS("*", "pStyle")[0]?.getAttribute("w:val");
                    const text = paragraph(block);
                    return style && /^(title|heading)/i.test(style) ? <h3 key={i}>{text}</h3> : <p key={i}>{text}</p>;
                }
                if (block.localName !== "tbl") return null;
                const records = Array.from(block.getElementsByTagNameNS("*", "tr"), (row) =>
                    Array.from(row.children).filter((cell) => cell.localName === "tc"),
                );
                return (
                    <TableViewport key={i} pinEdges={false}>
                        <Table numberRows={false}>
                            <TableBody columns={records[0]?.length || 1}>
                                {Array.from(records.entries(), ([r, cells]) => (
                                    <tr key={r}>
                                        {Array.from(cells.entries(), ([c, cell]) => (
                                            <td key={c}>
                                                {Array.from(cell.getElementsByTagNameNS("*", "p"), paragraph).join(
                                                    "\n",
                                                )}
                                            </td>
                                        ))}
                                    </tr>
                                ))}
                            </TableBody>
                        </Table>
                    </TableViewport>
                );
            })}
        </article>
    );
}

type Cell = string | boolean | Date | null;
function Sheet({ bytes, index, fail }: { bytes: Uint8Array; index: number; fail: () => void }) {
    const [rows, setRows] = useState<Cell[][]>();
    useEffect(() => {
        let active = true;
        async function load() {
            const { readSheet } = await import("read-excel-file/browser");
            if (!active) return;
            const cells = await readSheet(bytes, index + 1, { trim: false, parseNumber: (n) => n });
            if (active) setRows(cells);
        }
        void load().catch(() => {
            if (active) fail();
        });
        return () => {
            active = false;
        };
    }, [bytes, index, fail]);
    if (!rows) return <Spinner className="vq-preview-center" label={tx("Loading…")} />;
    return (
        <TableViewport pinEdges={false}>
            <Table numberRows={false}>
                <TableBody columns={rows[0]?.length || 1}>
                    {Array.from(rows.entries(), ([r, row]) => (
                        <tr key={r}>
                            {Array.from(row.entries(), ([c, cell]) => (
                                <td key={c}>
                                    {cell instanceof Date
                                        ? cell.toISOString().replace(/T00:00:00.000Z$/, "")
                                        : String(cell ?? "")}
                                </td>
                            ))}
                        </tr>
                    ))}
                </TableBody>
            </Table>
        </TableViewport>
    );
}

function Workbook({ sheets, bytes, fail }: { sheets: string[]; bytes: Uint8Array; fail: () => void }) {
    const prefix = useId();
    const [selected, select] = useState("0");
    const tabs = sheets.map((label, index) => ({ id: String(index), label }));
    return (
        <div className="vq-office-workbook">
            {tabs.map(({ id }, index) => (
                <SettingsPanel key={id} prefix={prefix} tab={id} selected={selected} className="vq-office-sheet">
                    {selected === id && <Sheet index={index} bytes={bytes} fail={fail} />}
                </SettingsPanel>
            ))}
            <SettingsTabList
                variant="line"
                className="vq-office-tabs"
                prefix={prefix}
                label={tx("Worksheet")}
                tabs={tabs}
                selected={selected}
                activate={select}
            />
        </div>
    );
}

// Reuse the original authorized bytes. Render text nodes only, without evaluating formulas or following relationships.
async function simpleView(file: File, part: File, fail: () => void) {
    const text = await part.text();
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw Error("Invalid XML");
    const xml = new DOMParser().parseFromString(text, "application/xml");
    if (xml.querySelector("parsererror")) throw Error("Invalid XML");
    if (part.name === "word/document.xml") {
        const body = xml.getElementsByTagNameNS("*", "body")[0];
        if (!body || !body.getElementsByTagNameNS("*", "t").length) throw Error("No text");
        return word(body);
    }
    const sheets = Array.from(xml.getElementsByTagNameNS("*", "sheet"), (sheet) => sheet.getAttribute("name") ?? "");
    if (!sheets.length) throw Error("Empty workbook");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { checkExcelArchive } = await import("../../lib/excel-archive");
    checkExcelArchive(bytes);
    return <Workbook sheets={sheets} bytes={bytes} fail={fail} />;
}

export function OfficePreview({ part, ...props }: Props) {
    const [simple, setSimple] = useState(false);
    const [content, setContent] = useState<ReactNode>();
    const { file, fail, zh } = props;
    const fallback = useCallback(() => setSimple(true), []);
    useEffect(() => {
        if (!simple || !part || content) return;
        let active = true;
        void simpleView(file, part, fail)
            .then((view) => {
                if (active) setContent(view);
            })
            .catch(() => {
                if (active) fail();
            });
        return () => {
            active = false;
        };
    }, [file, part, simple, fail, content]);
    if (!part) return <DocumentFrame {...props} />;
    const label = simple ? (zh ? "查看原版" : "Original layout") : zh ? "简洁预览" : "Simple preview";
    return (
        <>
            <AttachmentPreviewAction>
                <IconButton aria-label={label} tooltip={label} onClick={() => setSimple(!simple)}>
                    {simple ? <FileText size={16} /> : <BookOpen size={16} />}
                </IconButton>
            </AttachmentPreviewAction>
            <div className="vq-preview-body vq-office-preview">
                {simple ? (
                    (content ?? <Spinner className="vq-preview-center" label={tx("Loading…")} />)
                ) : (
                    <DocumentFrame {...props} fail={fallback} timeoutMs={5000} />
                )}
            </div>
        </>
    );
}
