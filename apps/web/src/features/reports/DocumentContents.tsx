import type { ReactNode } from "react";
import { Tooltip, UuidText } from "@veriq/ui";
import { Link } from "react-router-dom";
import { BreakdownPie } from "../../components/BreakdownPie";
import { reportAttemptLocation } from "./report-location";
import { CircleCheck, CircleX, CircleAlert, CircleMinus, Info, Wrench, type LucideIcon } from "lucide-react";
import { Table, TableBody, TableViewport } from "../../components/table-view";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { tx, useAppLocale } from "../../i18n/locale";

type Axis = { value: number | null; hits: number; total: number; weight: number };
export type DocumentData = {
    revision: number;
    latest: number;
    manage: boolean;
    execute: boolean;
    archive?: { state: string; at: string | null; actor: string | null };
    repositoryBytes: number;
    run: { outcome: string; snapshotHash: string };
    generatedAt: string;
    totals: Record<string, number>;
    attempts: {
        attempt: string;
        job: string;
        environment: string | null;
        caseVersion: string | null;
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
                const [x, y] = point(i, 118);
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

const icons = {
    success: CircleCheck,
    danger: CircleX,
    warning: CircleAlert,
    neutral: CircleMinus,
    info: Info,
    repair: Wrench,
} satisfies Record<string, LucideIcon>;
type Kind = keyof typeof icons;

function Marker({ kind, children }: { kind: Kind; children: ReactNode }) {
    const Icon = icons[kind];
    return (
        <span className="vq-doc-marker" data-kind={kind}>
            <Icon size={16} aria-hidden="true" />
            <span>{children}</span>
        </span>
    );
}

function Notes({ items }: { items: [Kind, string][] }) {
    const occurrences = new Map<string, number>();
    return (
        <ul className="vq-doc-notes">
            {items.map(([kind, text]) => {
                const note = `${kind}:${text}`;
                const occurrence = (occurrences.get(note) ?? 0) + 1;
                occurrences.set(note, occurrence);
                return (
                    <li key={`${note}:${occurrence}`}>
                        <Marker kind={kind}>{text}</Marker>
                    </li>
                );
            })}
        </ul>
    );
}

const outcomes: Record<string, Kind> = {
    PASSED: "success",
    FAILED: "danger",
    ERROR: "danger",
    INCOMPLETE: "warning",
    UNSTABLE: "warning",
    CANCELLED: "neutral",
    SKIPPED: "neutral",
};
function Result({ value }: { value: string }) {
    return (
        <Marker kind={outcomes[value] ?? "neutral"}>
            {outcomes[value] ? tx(`Run outcome: ${value}`) : value || tx("Pending")}
        </Marker>
    );
}

const outcomeColors: Record<string, string> = {
    PASSED: "#039855",
    FAILED: "#d92d20",
    ERROR: "#b54708",
    UNSTABLE: "#f79009",
    INCOMPLETE: "#7a5af8",
    CANCELLED: "#667085",
    SKIPPED: "#98a2b3",
};

function OutcomeBreakdown({ totals, label }: { totals: DocumentData["totals"]; label: string }) {
    const zh = useAppLocale().language === "zh";
    const total = Object.values(totals).reduce((n, x) => n + x, 0);
    if (!total) return <Notes items={[["neutral", zh ? "暂无执行结果" : "No results recorded"]]} />;
    const slices = Object.entries(totals).map(([key, value]) => ({
        key,
        value,
        color: outcomeColors[key] ?? "#475467",
    }));
    return (
        <div className="vq-doc-breakdown">
            <BreakdownPie className="vq-doc-pie" slices={slices} label={label} />
            <div>
                <strong>
                    {zh
                        ? `共 ${total} 个用例，按每个用例的最终结果统计`
                        : `${total} ${total === 1 ? "case" : "cases"} by final outcome`}
                </strong>
                <dl>
                    {slices.map(({ key, value, color }) => (
                        <div key={key}>
                            <dt>
                                <span aria-hidden="true" style={{ backgroundColor: color }} />
                                {outcomes[key] ? tx(`Run outcome: ${key}`) : key}
                            </dt>
                            <dd>{value}</dd>
                            <dd>{((100 * value) / total).toFixed(2)}%</dd>
                        </div>
                    ))}
                </dl>
            </div>
        </div>
    );
}

// Report revisions are complete snapshots. Keep the recorded order, including repeated attempts.
function Records({
    label,
    columns,
    children,
    className,
}: {
    label: string;
    columns: string[];
    children: ReactNode;
    className?: string;
}) {
    return (
        <TableViewport className="vq-doc-records">
            <Table appearance="standard" className={className} aria-label={label}>
                <thead>
                    <tr>
                        {columns.map((name) => (
                            <th key={name} scope="col">
                                {name}
                            </th>
                        ))}
                    </tr>
                </thead>
                <TableBody columns={columns.length}>{children}</TableBody>
            </Table>
        </TableViewport>
    );
}

export function DocumentContents({
    document: d,
    workspace,
    runId,
    prefix,
    tabs,
}: {
    document: DocumentData;
    workspace: string;
    runId: string;
    prefix: string;
    tabs: string[];
}) {
    const zh = useAppLocale().language === "zh";
    const t = (cn: string, en: string) => (zh ? cn : en);
    const timestamp = useTableTimestamp();
    const labels = zh
        ? ["覆盖充分性", "执行完整性", "证据完整性", "证据一致性", "可复现性", "可追溯性"]
        : ["Coverage", "Completion", "Evidence", "Consistency", "Repeatability", "Traceability"];
    const evidence: Record<string, [Kind, string]> = {
        ACKNOWLEDGED: ["success", t("已确认", "Acknowledged")],
        RETIRED: ["neutral", t("已清理", "Retired")],
        RETIRING: ["neutral", t("清理中", "Retiring")],
        INCOMPLETE: ["warning", t("不完整", "Incomplete")],
        PENDING: ["info", tx("Pending")],
    };
    const defectKinds: Record<string, Kind> = {
        OPEN: "danger",
        IN_PROGRESS: "info",
        READY_FOR_RETEST: "warning",
        CLOSED: "success",
    };
    const jobs = new Map(d.attempts.map((x) => [x.attempt, x.job]));
    const executionLink = (job: string | undefined, attempt?: string) => {
        if (!job) return attempt;
        const id = attempt ?? job;
        return (
            <Tooltip content={id}>
                <Link to={reportAttemptLocation(workspace, runId, job, attempt)} target="_blank" rel="noopener">
                    <UuidText withTooltip={false}>{id}</UuidText>
                </Link>
            </Tooltip>
        );
    };
    const defectLink = (defect: DocumentData["defects"][number]) => (
        <Link
            to={`/quality/test-defects?${new URLSearchParams({ workspaceId: workspace, defectId: defect.id })}`}
            target="_blank"
            rel="noopener"
        >
            {defect.title}
        </Link>
    );
    const { score, axes, algorithm, availableWeight } = d.confidence;
    const duration = (ms: number | null) => (ms == null ? t("未知", "Unknown") : ms + " ms");
    const elapsed = d.attempts.some((x) => x.elapsedMs == null)
        ? null
        : d.attempts.reduce((n, x) => n + (x.elapsedMs ?? 0), 0);
    const hasCase = d.attempts.some((x) => x.caseVersion);
    const hasEnvironment = d.attempts.some((x) => x.environment);
    const suggestions = d.analysis?.suggestions ?? [];
    const noAttempts = <Notes items={[["neutral", t("暂无执行尝试", "No attempts recorded")]]} />;
    const contents = [
        <div key="conclusion" className="vq-doc-conclusion">
            <div>
                <strong>
                    <Result value={d.run.outcome} />
                </strong>
                <span>
                    {d.run.outcome === "PASSED"
                        ? t(
                              "请结合覆盖范围和遗留风险判断是否发布。",
                              "Review coverage and remaining risks before release.",
                          )
                        : t(
                              "建议解决失败或未完成项并复测后再发布。",
                              "Resolve failed or incomplete cases and retest before release.",
                          )}
                </span>
            </div>
            <span>
                V{d.revision} · {t("生成时间", "Generated")}{" "}
                <time dateTime={d.generatedAt}>{timestamp(d.generatedAt)}</time>
            </span>
        </div>,
        <>
            <dl className="vq-doc-meta">
                <dt>{t("运行 ID", "Run ID")}</dt>
                <dd>
                    <Link
                        to={`/reports?${new URLSearchParams({ workspaceId: workspace, runId })}`}
                        target="_blank"
                        rel="noopener"
                    >
                        <code>{runId}</code>
                    </Link>
                </dd>
                {d.run.snapshotHash && (
                    <>
                        <dt>{t("快照 SHA-256", "Snapshot SHA-256")}</dt>
                        <dd>
                            <code>{d.run.snapshotHash}</code>
                        </dd>
                    </>
                )}
            </dl>
            {d.attempts.length ? (
                <Records
                    label={tabs[1]}
                    columns={[
                        t("用例执行 ID", "Case execution ID"),
                        t("尝试 ID", "Attempt ID"),
                        ...(hasCase ? [t("用例版本 ID", "Case version ID")] : []),
                        ...(hasEnvironment ? [t("环境版本 ID", "Environment version ID")] : []),
                        t("浏览器模式", "Browser mode"),
                    ]}
                >
                    {d.attempts.map((x) => (
                        <tr key={x.attempt}>
                            <td data-print-id={x.job}>{executionLink(x.job)}</td>
                            <td data-print-id={x.attempt}>{executionLink(jobs.get(x.attempt), x.attempt)}</td>
                            {hasCase && <td data-print-id={x.caseVersion}>{x.caseVersion}</td>}
                            {hasEnvironment && <td data-print-id={x.environment}>{x.environment}</td>}
                            <td>
                                {x.headless == null
                                    ? null
                                    : x.headless
                                      ? t("无头模式", "Headless")
                                      : t("窗口模式", "Windowed")}
                            </td>
                        </tr>
                    ))}
                </Records>
            ) : (
                noAttempts
            )}
        </>,
        <>
            <OutcomeBreakdown totals={d.totals} label={t("用例执行结果分布", "Case outcomes")} />
            <div className="vq-doc-summary">
                <span>
                    {t("执行尝试", "Attempts")} <strong>{d.attempts.length}</strong>
                </span>
                <span>
                    {t("创建至关闭累计耗时", "Total time from creation to closure")}{" "}
                    <strong>{duration(elapsed)}</strong>
                </span>
            </div>
        </>,
        <>
            <div className="vq-doc-summary">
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
                <span>
                    {t("可用权重", "Available weight")} {availableWeight}%
                </span>
            </div>
            <div className="vq-doc-radar">
                <Radar axes={axes} names={labels} />
                <Records
                    label={tabs[3]}
                    columns={[
                        t("维度", "Dimension"),
                        t("权重", "Weight"),
                        t("符合数 / 总数", "Hits / Total"),
                        t("得分", "Score"),
                    ]}
                >
                    {axes.map((axis, i) => (
                        <tr key={labels[i]}>
                            <td>{labels[i]}</td>
                            <td className="vq-table-center">{axis.weight}%</td>
                            <td className="vq-table-center">{axis.total ? axis.hits + " / " + axis.total : "—"}</td>
                            <td className="vq-table-center">{axis.value ?? t("暂无依据", "Unavailable")}</td>
                        </tr>
                    ))}
                </Records>
            </div>
        </>,
        <>
            {d.defects.length ? (
                <Records
                    className="vq-doc-defects"
                    label={tabs[4]}
                    columns={[t("缺陷名称", "Defect"), t("状态", "Status"), t("尝试 ID", "Attempt ID")]}
                >
                    {d.defects.map((x) => (
                        <tr key={x.id}>
                            <td>{defectLink(x)}</td>
                            <td>
                                <Marker kind={defectKinds[x.state] ?? "neutral"}>
                                    {defectKinds[x.state] ? tx(`Test defect state ${x.state}`) : x.state}
                                </Marker>
                            </td>
                            <td data-print-id={x.attempt}>{executionLink(jobs.get(x.attempt), x.attempt)}</td>
                        </tr>
                    ))}
                </Records>
            ) : (
                <Notes items={[["info", t("尚无关联缺陷", "No linked defects")]]} />
            )}
            {d.analysis?.basis && <Notes items={[["info", d.analysis.basis]]} />}
        </>,
        <>
            {suggestions.length > 0 && <Notes items={suggestions.map((s) => ["repair", s])} />}
            {d.defects.length > 0 && (
                <Records
                    className="vq-doc-defects"
                    label={tabs[5]}
                    columns={[t("缺陷名称", "Defect"), t("建议措施", "Suggested action")]}
                >
                    {d.defects.map((x) => (
                        <tr key={x.id}>
                            <td>{defectLink(x)}</td>
                            <td>
                                {x.plan === "ENVIRONMENT"
                                    ? t(
                                          "核对引擎版本、访问权限和网络连通性，修复后在原环境重跑。",
                                          "Check engine compatibility, permissions and network connectivity. " +
                                              "Rerun in the original environment.",
                                      )
                                    : t(
                                          "对照失败断言、请求响应和业务规则，定位差异并补充回归用例。",
                                          "Compare the failed assertion against responses and requirements, " +
                                              "then add regression coverage.",
                                      )}
                            </td>
                        </tr>
                    ))}
                </Records>
            )}
            {!d.defects.length && !suggestions.length && (
                <Notes items={[["neutral", t("暂无修复建议", "No suggested repairs")]]} />
            )}
        </>,
        <Notes
            key="risks"
            items={[
                [
                    "warning",
                    t(
                        "未关联需求、未采集证据或未复测的场景无法推断。",
                        "Unmapped requirements, unavailable evidence and untested retries limit conclusions.",
                    ),
                ],
                [
                    "info",
                    t("敏感策略禁止采集的证据不计入缺失。", "Evidence excluded by policy does not count as missing."),
                ],
            ]}
        />,
        <Notes
            key="method"
            items={[
                [
                    "info",
                    algorithm +
                        " · " +
                        t(
                            "参考 NIST Assurance Case 的证据追溯思路和 OECD 综合指标方法，按有效维度加权平均。",
                            "Uses NIST Assurance Case evidence traceability and OECD composite indicators. " +
                                "Scores are weighted across available dimensions.",
                        ),
                ],
                [
                    "neutral",
                    t(
                        "可用权重低于 50% 或无有效执行时不评分。",
                        "No score below 50% available weight or without completed cases.",
                    ),
                ],
                [
                    "warning",
                    t(
                        "关键证据或追溯为零时最高 59.99 分，可用权重不足 85% 时最高 79.99 分。",
                        "The score is capped at 59.99 without evidence or traceability and at 79.99 below 85% " +
                            "available weight.",
                    ),
                ],
                ["info", t("分数不代表通过率或概率。", "The score does not represent a pass rate or probability.")],
            ]}
        />,
        d.attempts.length ? (
            <Records
                key="evidence"
                label={tabs[8]}
                columns={[
                    t("尝试 ID", "Attempt ID"),
                    t("执行结果", "Outcome"),
                    t("证据状态", "Evidence status"),
                    t("创建至关闭耗时", "Time from creation to closure"),
                ]}
            >
                {d.attempts.map((x) => {
                    const [kind, text] = evidence[x.evidence] ?? ["neutral", x.evidence];
                    return (
                        <tr key={x.attempt}>
                            <td data-print-id={x.attempt}>{executionLink(jobs.get(x.attempt), x.attempt)}</td>
                            <td>
                                <Result value={x.outcome} />
                            </td>
                            <td>
                                <Marker kind={kind}>{text}</Marker>
                            </td>
                            <td>{duration(x.elapsedMs)}</td>
                        </tr>
                    );
                })}
            </Records>
        ) : (
            noAttempts
        ),
    ];
    return (
        <>
            {tabs.map((label, i) => (
                <section
                    key={label}
                    data-num={i}
                    id={`${prefix}-${i}-panel`}
                    role="tabpanel"
                    aria-labelledby={`${prefix}-${i}-tab`}
                >
                    <h3>
                        {i + 1}. {label}
                    </h3>
                    {contents[i]}
                </section>
            ))}
        </>
    );
}
