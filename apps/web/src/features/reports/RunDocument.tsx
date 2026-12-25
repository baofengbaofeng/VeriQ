import { useState, useRef, useId } from "react";
import { useQuery, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Archive, ChevronLeft, ChevronRight, Ellipsis, Printer, RefreshCw } from "lucide-react";
import { DocumentContents, type DocumentData } from "./DocumentContents";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { Button, IconButton } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { SettingsTabHeader, SettingsTabList } from "../../components/SettingsTabs";
import { useAction, Notice } from "../../components/ui";
import { useAppLocale } from "../../i18n/locale";
import { request } from "../../transport/api";
import "./document.css";
type ArchiveProps = { workspace: string; ids: string[]; done: () => void };
export function ArchiveButton(props: ArchiveProps) {
    const zh = useAppLocale().language === "zh";
    const { ids } = props;
    const [open, set] = useState(false);
    return (
        <>
            <Button tone="secondary" disabled={ids.length === 0} onClick={() => set(true)}>
                {zh ? "归档" : "Archive"} ({ids.length})
            </Button>
            <ArchiveDialog {...props} open={open} onOpenChange={set} />
        </>
    );
}
function ArchiveDialog({
    workspace,
    ids,
    done,
    open,
    onOpenChange,
}: ArchiveProps & { open: boolean; onOpenChange: (value: boolean) => void }) {
    const zh = useAppLocale().language === "zh";
    const a = useAction();
    return (
        <FormDialog
            size="large"
            title={zh ? "确认归档任务？" : "Archive runs?"}
            description={
                zh
                    ? "仓库、索引和分析临时文件将被删除，无法再次检索原代码。报告与历史证据按保留策略保存。"
                    : "Repository snapshots and indexes will be deleted. Reports and historical evidence remain subject to retention policies."
            }
            open={open}
            onOpenChange={onOpenChange}
        >
            <Button
                disabled={a.busy}
                onClick={() =>
                    void a.submit(async (complete) => {
                        for (const id of ids)
                            await request("/workspaces/" + workspace + "/runs/" + id + "/archive", "POST", {
                                confirm: true,
                            });
                        onOpenChange(false);
                        done();
                        complete(zh ? "归档请求已提交" : "Archive requested");
                    })
                }
            >
                {zh ? "确认归档" : "Confirm archive"}
            </Button>
            <Notice error={a.error} />
        </FormDialog>
    );
}
export function RunDocument({ workspace, id }: { workspace: string; id: string }) {
    const zh = useAppLocale().language === "zh",
        t = (cn: string, en: string) => (zh ? cn : en);
    const p = useId(),
        [section, activate] = useState("0"),
        [revision, version] = useState(0),
        box = useRef<HTMLDivElement>(null),
        a = useAction();
    const [archiving, setArchiving] = useState(false);
    const timestamp = useTableTimestamp();
    const client = useQueryClient();
    const documentKey = ["workspace", workspace, "report-document", id];
    const base = "/workspaces/" + workspace + "/runs/" + id + "/document";
    const query = useQuery({
        queryKey: [...documentKey, revision],
        placeholderData: keepPreviousData,
        queryFn: ({ signal }) =>
            request<DocumentData>(base + (revision ? "?revision=" + revision : ""), "GET", undefined, signal),
        refetchInterval: (q) =>
            !q.state.data?.latest || ["QUEUED", "CLEANING"].includes(q.state.data?.archive?.state ?? "") ? 4000 : false,
    });
    const d = query.data;
    if (!d)
        return <p role="status">{query.isError ? t("报告暂不可用", "Report unavailable") : t("加载中", "Loading")}</p>;
    const tabs = zh
        ? ["整体结论", "测试范围", "执行指标", "置信度", "缺陷分析", "修复方案", "遗留风险", "评分方法", "证据索引"]
        : ["Conclusion", "Scope", "Metrics", "Confidence", "Defects", "Repairs", "Risks", "Method", "Evidence"];
    const menuLabel = t("报告操作", "Report actions");
    const archiveLabel: Record<string, string> = {
        QUEUED: t("等待归档", "Queued"),
        CLEANING: t("正在清理", "Cleaning up"),
        ARCHIVED: t("已归档", "Archived"),
        FAILED: t("归档失败", "Archive failed"),
    };
    const refresh = () => client.invalidateQueries({ queryKey: documentKey });
    const actions = (
        <DropdownMenu.Root modal={false}>
            <DropdownMenu.Trigger asChild>
                <IconButton
                    tone="ghost"
                    aria-label={menuLabel}
                    tooltip={menuLabel}
                    disabled={query.isPlaceholderData || a.busy}
                >
                    <Ellipsis aria-hidden="true" size={18} />
                </IconButton>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
                <DropdownMenu.Content
                    className="vq-dropdown vq-doc-menu"
                    align="end"
                    sideOffset={4}
                    collisionPadding={8}
                    aria-label={menuLabel}
                >
                    {d.execute && (
                        <DropdownMenu.Item
                            className="vq-dropdown-item"
                            onSelect={() =>
                                void a.submit(async () => {
                                    await request(base, "POST", { revision: d.latest });
                                    version(0);
                                    await refresh();
                                })
                            }
                        >
                            <RefreshCw size={16} aria-hidden="true" />
                            {d.latest ? t("重新生成", "Regenerate") : t("生成报告", "Generate report")}
                        </DropdownMenu.Item>
                    )}
                    {d.latest > 0 && (
                        <>
                            <DropdownMenu.Item
                                className="vq-dropdown-item"
                                disabled={d.revision <= 1}
                                onSelect={() => version(d.revision - 1)}
                            >
                                <ChevronLeft size={16} aria-hidden="true" />
                                {t("上一版", "Older")}
                            </DropdownMenu.Item>
                            <DropdownMenu.Item
                                className="vq-dropdown-item"
                                disabled={d.revision >= d.latest}
                                onSelect={() => version(d.revision + 1)}
                            >
                                <ChevronRight size={16} aria-hidden="true" />
                                {t("下一版", "Newer")}
                            </DropdownMenu.Item>
                            <DropdownMenu.Item className="vq-dropdown-item" onSelect={() => window.print()}>
                                <Printer size={16} aria-hidden="true" />
                                {t("打印 / 保存 PDF", "Print / Save PDF")}
                            </DropdownMenu.Item>
                        </>
                    )}
                    {d.manage && (!d.archive || d.archive.state === "FAILED") && (
                        <DropdownMenu.Item className="vq-dropdown-item" onSelect={() => setArchiving(true)}>
                            <Archive size={16} aria-hidden="true" />
                            {t("归档", "Archive")} (1)
                        </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Label className="vq-doc-storage">
                        <span>
                            {t("仓库存储", "Repository storage")} · {(d.repositoryBytes / 1048576).toFixed(2)} MiB
                        </span>
                        {d.archive && (
                            <>
                                <span>{archiveLabel[d.archive.state] ?? d.archive.state}</span>
                                {d.archive.actor && <code>{d.archive.actor}</code>}
                                {d.archive.at && <time dateTime={d.archive.at}>{timestamp(d.archive.at)}</time>}
                            </>
                        )}
                    </DropdownMenu.Label>
                </DropdownMenu.Content>
            </DropdownMenu.Portal>
        </DropdownMenu.Root>
    );
    return (
        <div className="vq-document">
            <SettingsTabHeader actions={actions}>
                {d.revision > 0 ? (
                    <SettingsTabList
                        prefix={p}
                        tabs={tabs.map((label, i) => ({ label, id: String(i) }))}
                        selected={section}
                        activate={(v) => {
                            activate(v);
                            const target = box.current?.children[Number(v)] as HTMLElement | undefined;
                            if (target && box.current) box.current.scrollTop = target.offsetTop;
                        }}
                        label={t("报告章节", "Report sections")}
                        variant="default"
                    />
                ) : (
                    <p>
                        {t(
                            "执行结束并完成证据采集后可生成报告",
                            "Reports are available after execution and evidence collection",
                        )}
                    </p>
                )}
            </SettingsTabHeader>
            <ArchiveDialog
                workspace={workspace}
                ids={[id]}
                open={archiving}
                onOpenChange={setArchiving}
                done={() => void refresh()}
            />
            <Notice error={a.error} />
            {d.revision > 0 && (
                <div
                    ref={box}
                    className="vq-doc-body"
                    aria-busy={query.isPlaceholderData}
                    onScroll={(e) => {
                        let current = 0;
                        for (const child of e.currentTarget.children) {
                            if ((child as HTMLElement).offsetTop <= e.currentTarget.scrollTop + 8)
                                current = Number(child.getAttribute("data-num"));
                        }
                        activate(String(current));
                    }}
                >
                    <DocumentContents workspace={workspace} document={d} runId={id} prefix={p} tabs={tabs} />
                </div>
            )}
        </div>
    );
}
