import { useState, useRef, useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../../components";
import { FormDialog } from "../../components/FormDialog";
import { SettingsTabList } from "../../components/SettingsTabs";
import { useAction, Notice } from "../../components/ui";
import { useAppLocale } from "../../i18n/locale";
import { request } from "../../transport/api";
import "./document.css";
type Axis = { value: number | null; hits: number; total: number; weight: number };
type DocumentData = {
    revision: number;
    latest: number;
    manage: boolean;
    execute: boolean;
    archive?: { state: string; at: string; actor: string };
    repositoryBytes: number;
    run: { outcome: string; snapshotHash: string };
    generatedAt: string;
    totals: Record<string, number>;
    attempts: {
        attempt: string;
        job: string;
        environment: string;
        caseVersion: string;
        headless: boolean | null;
        outcome: string;
        elapsedMs: number | null;
        evidence: string;
    }[];
    defects: { id: string; title: string; state: string; attempt: string; plan: string }[];
    confidence: { axes: Axis[]; score: number | null; algorithm: string; availableWeight: number };
    analysis?: { basis: string; suggestions: string[] };
};
function Radar({ axes, names }: { axes: Axis[]; names: string[] }) {
    const point = (i: number, r: number) =>
        [205 + Math.sin((Math.PI * i) / 3) * r, 130 - Math.cos((Math.PI * i) / 3) * r] as const;
    const ring = (r: number) => axes.map((_, i) => point(i, r).join(",")).join(" ");
    return (
        <svg viewBox="0 0 410 260" role="img" aria-label={names.join(" · ")} width="410" height="260">
            {[20, 40, 60, 80, 100].map((n) => (
                <polygon key={n} points={ring(n)} fill="none" stroke="currentColor" opacity=".2" />
            ))}
            {axes.map((v, i) => {
                const [x, y] = point(i, 124);
                return (
                    <g key={names[i]}>
                        <line
                            x1="205"
                            y1="130"
                            x2={point(i, 100)[0]}
                            y2={point(i, 100)[1]}
                            stroke="currentColor"
                            opacity=".25"
                        />
                        <text x={x} y={y} textAnchor="middle" dominantBaseline="middle" fill="currentColor">
                            {names[i]} {v.value ?? "—"}
                        </text>
                    </g>
                );
            })}
            <polygon
                points={axes.map(({ value }, i) => point(i, value ?? 0).join(",")).join(" ")}
                fill="#465fff"
                fillOpacity=".18"
                stroke="#6172f3"
            />
            {axes.map(
                ({ value }, i) =>
                    value !== null && (
                        <circle key={names[i]} cx={point(i, value)[0]} cy={point(i, value)[1]} r={3} fill="#465fff" />
                    ),
            )}
        </svg>
    );
}
export function ArchiveButton({ workspace, ids, done }: { workspace: string; ids: string[]; done: () => void }) {
    const zh = useAppLocale().language === "zh",
        a = useAction();
    const [open, set] = useState(false);
    return (
        <>
            <Button tone="secondary" disabled={ids.length === 0} onClick={() => set(true)}>
                {zh ? "归档" : "Archive"} ({ids.length})
            </Button>
            <FormDialog
                size="large"
                title={zh ? "确认归档任务？" : "Archive runs?"}
                description={
                    zh
                        ? "仓库、索引和分析临时文件将被删除，无法再次检索原代码。报告与历史证据按保留策略保存。"
                        : "Repository snapshots and indexes will be deleted. Reports and historical evidence remain subject to retention policies."
                }
                open={open}
                onOpenChange={set}
            >
                <Button
                    disabled={a.busy}
                    onClick={() =>
                        void a.submit(async (complete) => {
                            for (const id of ids)
                                await request("/workspaces/" + workspace + "/runs/" + id + "/archive", "POST", {
                                    confirm: true,
                                });
                            set(false);
                            done();
                            complete(zh ? "归档请求已提交" : "Archive requested");
                        })
                    }
                >
                    {zh ? "确认归档" : "Confirm archive"}
                </Button>
                <Notice error={a.error} />
            </FormDialog>
        </>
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
    const base = "/workspaces/" + workspace + "/runs/" + id + "/document";
    const query = useQuery({
        queryKey: ["workspace", workspace, "report-document", id, revision],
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
    const labels = zh
        ? ["覆盖充分性", "执行完整性", "证据完整性", "证据一致性", "可复现性", "可追溯性"]
        : ["Coverage", "Completion", "Evidence", "Consistency", "Repeatability", "Traceability"];
    const total = Object.values(d.totals ?? {}).reduce((n, x) => n + x, 0);
    const score = d.confidence?.score;
    const contents =
        d.revision > 0
            ? [
                  <>
                      <strong>
                          {d.run.outcome} · V{d.revision}
                      </strong>{" "}
                      · {d.generatedAt}
                      <p>
                          {d.run.outcome === "PASSED"
                              ? t(
                                    "执行通过，请结合覆盖范围和遗留风险判断是否发布。",
                                    "Passed. Review scope and remaining risks before release.",
                                )
                              : t(
                                    "建议解决失败或未完成项并复测后再发布。",
                                    "Resolve failed or incomplete cases and retest before release.",
                                )}
                      </p>
                  </>,
                  <>
                      <code>{id}</code>
                      <p>SHA-256 · {d.run.snapshotHash}</p>
                      {d.attempts.map((x) => (
                          <p key={x.attempt}>
                              {x.job} · {x.caseVersion} · {x.environment} ·{" "}
                              {x.headless == null ? "—" : x.headless ? "Headless" : t("窗口模式", "Windowed")}
                          </p>
                      ))}
                  </>,
                  <>
                      {Object.entries(d.totals).map(([k, v]) => (
                          <p key={k}>
                              {k} · {v} / {total} · {total ? ((100 * v) / total).toFixed(2) : 0}%
                          </p>
                      ))}
                      <p>
                          {t("执行尝试", "Attempts")} · {d.attempts.length} ·{" "}
                          {t("创建至关闭累计耗时", "Total time from creation to closure")} ·{" "}
                          {d.attempts.some((x) => x.elapsedMs == null)
                              ? t("未知", "Unknown")
                              : d.attempts.reduce((s, x) => s + (x.elapsedMs ?? 0), 0) + " ms"}
                      </p>
                  </>,
                  <>
                      <strong>
                          {score == null
                              ? t("依据不足，无法评分", "Insufficient evidence")
                              : score.toFixed(2) +
                                " / 100 · " +
                                (zh
                                    ? ["低", "较低", "中等", "高", "很高"]
                                    : ["Low", "Limited", "Moderate", "High", "Very high"])[
                                    score >= 90 ? 4 : score >= 80 ? 3 : score >= 70 ? 2 : score >= 60 ? 1 : 0
                                ]}
                      </strong>
                      <div className="vq-doc-radar">
                          <Radar axes={d.confidence.axes} names={labels} />
                          <div>
                              {d.confidence.axes.map((axis, i) => (
                                  <p key={labels[i]}>
                                      {labels[i]} · {axis.weight}% ·{" "}
                                      {axis.total
                                          ? axis.hits + " / " + axis.total + " · " + axis.value
                                          : t("暂无依据", "Unavailable")}
                                  </p>
                              ))}
                          </div>
                      </div>
                  </>,
                  <>
                      {d.defects.length === 0
                          ? t("尚无关联缺陷", "No linked defects")
                          : d.defects.map((x) => (
                                <p key={x.id}>
                                    {x.title} · {x.state} · {x.attempt}
                                </p>
                            ))}
                      {d.analysis && <p>{d.analysis.basis}</p>}
                  </>,
                  <>
                      {d.analysis?.suggestions.map((s) => (
                          <p key={s}>{s}</p>
                      ))}
                      {d.defects.map((x) => (
                          <p key={x.id}>
                              {x.title} ·{" "}
                              {x.plan === "ENVIRONMENT"
                                  ? t(
                                        "核对引擎版本、访问权限和网络连通性，修复后在原环境重跑。",
                                        "Check engine compatibility, permissions and network connectivity. Rerun in the original environment.",
                                    )
                                  : t(
                                        "对照失败断言、请求响应和业务规则，定位差异并补充回归用例。",
                                        "Compare the failed assertion against responses and requirements, then add regression coverage.",
                                    )}
                          </p>
                      ))}
                      {!d.defects.length && !d.analysis && "—"}
                  </>,
                  <p key="risks">
                      {t(
                          "未关联需求、未采集证据或未复测的场景无法推断。敏感策略禁止的证据不计入缺失。",
                          "Unmapped requirements, unavailable evidence and untested retries limit conclusions. Policy exclusions are not missing evidence.",
                      )}
                  </p>,
                  <p key="method">
                      {d.confidence.algorithm} ·{" "}
                      {t(
                          "依据 NIST Assurance Case 的证据追溯思路和 OECD 综合指标方法。平台按有效维度加权平均，可用权重低于 50% 或无有效执行时不评分。关键证据或追溯为零时最高 59.99，可用权重不足 85% 时最高 79.99。分数不代表通过率或概率。",
                          "Uses evidence traceability (NIST Assurance Case) and composite indicators (OECD). Weighted mean over available axes. No score below 50% weight or without completed cases. Capped at 59.99 without evidence or traceability and 79.99 below 85% weight. Not a probability.",
                      )}
                  </p>,
                  <>
                      {d.attempts.map((x) => (
                          <p key={x.attempt}>
                              <code>{x.attempt}</code> · {x.outcome} · {x.evidence} ·{" "}
                              {t("创建至关闭耗时", "Time from creation to closure")} ·{" "}
                              {x.elapsedMs == null ? t("未知", "Unknown") : x.elapsedMs + " ms"}
                          </p>
                      ))}
                  </>,
              ]
            : [];
    return (
        <div className="vq-document">
            <div className="vq-doc-actions">
                {d.execute && (
                    <Button
                        disabled={a.busy}
                        onClick={() =>
                            void a.submit(async () => {
                                await request(base, "POST", { revision: d.latest });
                                version(0);
                                await query.refetch();
                            })
                        }
                    >
                        {d.latest ? t("重新生成", "Regenerate") : t("生成报告", "Generate report")}
                    </Button>
                )}
                {d.latest > 0 && (
                    <>
                        <Button tone="secondary" disabled={d.revision <= 1} onClick={() => version(d.revision - 1)}>
                            {t("上一版", "Older")}
                        </Button>
                        <Button
                            tone="secondary"
                            disabled={d.revision >= d.latest}
                            onClick={() => version(d.revision + 1)}
                        >
                            {t("下一版", "Newer")}
                        </Button>
                        <Button tone="secondary" onClick={() => window.print()}>
                            {t("打印 / 保存 PDF", "Print / Save PDF")}
                        </Button>
                    </>
                )}
                {d.manage && (!d.archive || d.archive.state === "FAILED") && (
                    <ArchiveButton workspace={workspace} ids={[id]} done={() => void query.refetch()} />
                )}
                <span>
                    {t("仓库存储", "Repositories")} · {(d.repositoryBytes / 1048576).toFixed(2)} MiB{" "}
                    {d.archive && [d.archive.state, d.archive.actor, d.archive.at].join(" · ")}
                </span>
            </div>
            <Notice error={a.error} />
            {!d.revision ? (
                <p>
                    {t(
                        "执行结束并完成证据采集后可生成报告",
                        "Reports are available after execution and evidence collection",
                    )}
                </p>
            ) : (
                <>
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
                    <div
                        ref={box}
                        className="vq-doc-body"
                        onScroll={(e) => {
                            let current = 0;
                            for (const child of e.currentTarget.children) {
                                if ((child as HTMLElement).offsetTop <= e.currentTarget.scrollTop + 8)
                                    current = Number(child.getAttribute("data-num"));
                            }
                            activate(String(current));
                        }}
                    >
                        {tabs.map((label, i) => (
                            <section key={label} data-num={i}>
                                <h3>
                                    {i + 1}. {label}
                                </h3>
                                {contents[i]}
                            </section>
                        ))}
                    </div>
                </>
            )}
        </div>
    );
}
