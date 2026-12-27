import { Button, useAppLocale, useOperationFeedback } from "@veriq/web/desktop";
import { desktopErrorMessage } from "../../../shared/desktop-errors";
import { useEffect, useRef, useState } from "react";
import {
    localRetentionDefaults,
    parseLocalRetentionCommand,
    parseLocalRetentionOutcome,
    type LocalRetentionOutcome,
} from "../../../shared/retention-policy";

/**
 * The local retention form sends only the limited workspace and numeric budgets, and paths and file selection always
 * stay in the trusted Agent; a synchronous request latch prevents a double click from replaying before React refreshes
 * the busy state, and leaving the page or closing the window is not misrepresented as a native cleanup already undone
 * or rolled back. Before the operation, main shows a real native confirmation,
 * and the renderer cannot submit a confirmed flag directly. Current workspace changes affect only later operations,
 * and an operation already started always retains its actual workspace identifier. There is no cancel
 * button because persistent retirement does not support guaranteeing undo by closing the UI. Results show only the
 * limited counters returned by the Agent,
 * and request completion is not equated with the entire profile having been cleared.
 */
export function RetentionPanel({
    workspaceId,
    unavailable,
    onCompleted,
}: {
    workspaceId: string | undefined;
    unavailable: boolean;
    onCompleted: () => Promise<void>;
}) {
    const { language } = useAppLocale();
    const [policy, setPolicy] = useState({ ...localRetentionDefaults });
    const [pending, setPending] = useState(false);
    const { showPending } = useOperationFeedback();
    const pendingFeedback = useRef<ReturnType<typeof showPending>>();
    /**
     * The in-request state uses a synchronous ref rather than relying only on the next React render, so two quick
     * submissions cannot send two native requests before disabled takes effect; the mount marker only controls late UI
     * updates and never treats component unmount as cancellation of a background operation or transaction rollback.
     * Parameter input retains the value the user just entered and is not reset by polling state. The workspace is
     * provided by the parent's real Agent state, and the Agent re-checks it. Disabling input
     * does not change an already sent command or guess that file deletion completed. Remounting after StrictMode
     * cleanup re-enables UI updates,
     * and resources leak no global listeners.
     */
    const running = useRef(false);
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            pendingFeedback.current?.withdraw();
        };
    }, []);
    const fields: { name: keyof typeof localRetentionDefaults; label: string }[] = [
        { name: "rawSuccessDays", label: language === "zh" ? "成功原始证据天数" : "Successful raw evidence days" },
        { name: "rawFailureDays", label: language === "zh" ? "其他结果原始证据天数" : "Other raw evidence days" },
        // Metadata and bundle ages are required by IPC but do not control run-cache cleanup.
        { name: "batchSize", label: language === "zh" ? "本次批量上限" : "Batch limit" },
    ];
    /**
     * A submission first parses the limited numbers and calls only the explicit pruneCache capability, refreshing the
     * interface after obtaining the real result; if the result returned but refresh failed, the message must
     * distinguish these two facts, so the user does not mistake cleanup for failed and replay the same batch. The
     * result dialog stores only limited counters and the original workspace, not host paths or exception objects.
     * Native confirmation cancellation indicates through a known error code that the protected operation was not sent.
     * Once real maintenance starts, no AbortController or cancel button is provided that would falsely claim undo.
     * finally releasing the UI request latch does not mean an unknown Agent request has terminated. Later batches can
     * only be resubmitted by the user, and hasMore does not drive automatic timed cleanup.
     */
    async function prune() {
        if (running.current || !workspaceId) return;
        running.current = true;
        setPending(true);
        const pending = showPending(
            language === "zh"
                ? "正在等待原生确认或清理；已开始的操作不能通过关闭界面撤销。"
                : "Awaiting native confirmation or cleanup; closing the UI cannot undo a started operation.",
            {
                trigger: document.activeElement instanceof HTMLElement ? document.activeElement : document.body,
                onClose: () => {},
                dismissible: false,
            },
        );
        pendingFeedback.current = pending;
        try {
            const command = parseLocalRetentionCommand({
                operation: "pruneCache",
                workspaceId,
                ...policy,
            });
            const value = parseLocalRetentionOutcome(await window.veriq.local(command));
            if (!mounted.current) return;
            let warning = "";
            try {
                await onCompleted();
            } catch {
                warning =
                    language === "zh"
                        ? "本批已返回真实结果，但界面刷新未完成；请先刷新，不要重复清理。"
                        : "The batch returned an outcome, but refreshing failed. " +
                          "Refresh before requesting another cleanup.";
            }
            if (mounted.current)
                pending.complete("success", {
                    text: language === "zh" ? "本机清理已完成" : "Local cleanup completed",
                    details: <RetentionOutcome workspaceId={command.workspaceId} outcome={value} warning={warning} />,
                });
        } catch (failure) {
            if (mounted.current) pending.complete("failure", desktopErrorMessage(failure, language));
        } finally {
            running.current = false;
            if (pendingFeedback.current === pending) pendingFeedback.current = undefined;
            if (mounted.current) setPending(false);
        }
    }
    /**
     * All retention options use associated labels and native number constraints, and the disabled fieldset covers both
     * keyboard and mouse submission; results are presented as localized counters and explicitly retain retained
     * items and later batches, and an empty array or successful HTTP status cannot be painted as the profile being
     * cleared.
     * When the workspace is missing, the reason is still shown, so the user need not guess why the button is
     * unavailable.
     * Busy state includes waiting for native confirmation, so a double click cannot replay a request.
     * The result area retains the Workspace of the original command, and switching workspaces does not relabel old
     * results.
     * The shared result dialog announces progress and final results, and failure is not expressed by color alone.
     * No arbitrary file browser or command argument input is rendered.
     */
    return (
        <section className="desktop-retention" aria-busy={pending}>
            <h2>{language === "zh" ? "本机保留期清理" : "Local retention cleanup"}</h2>
            <p>
                {language === "zh"
                    ? "仅清理当前工作区中已确认上传、已结束且超过保留期的运行缓存。" +
                      "执行元数据、离线包和待回传材料会保留。"
                    : "Only expired caches from completed, acknowledged runs in this workspace are eligible. " +
                      "Run metadata, offline packages and pending uploads are kept."}
            </p>
            <p>
                {language === "zh"
                    ? "成功与其他结果分别计龄。若设备设置了更长的最低保留期，按设备设置执行。"
                    : "Successes and other outcomes have separate retention periods. " +
                      "A longer device minimum takes precedence."}
            </p>
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    void prune();
                }}
            >
                <fieldset disabled={pending || unavailable || !workspaceId}>
                    <legend>{language === "zh" ? "保留策略" : "Retention policy"}</legend>
                    {fields.map(({ name, label }) => (
                        <label key={name}>
                            <span className="field-required" aria-hidden="true">
                                *
                            </span>
                            {label}
                            <input
                                type="number"
                                min={1}
                                max={name === "batchSize" ? 100 : 3650}
                                step={1}
                                required
                                value={Number.isNaN(policy[name]) ? "" : policy[name]}
                                onChange={(event) =>
                                    setPolicy((current) => ({
                                        ...current,
                                        [name]: event.target.value === "" ? Number.NaN : Number(event.target.value),
                                    }))
                                }
                            />
                        </label>
                    ))}
                    <Button tone="danger" type="submit">
                        {language === "zh" ? "核对并清理一批" : "Confirm and clean one batch"}
                    </Button>
                </fieldset>
            </form>
            {!workspaceId && <p>{language === "zh" ? "请先选择本机工作区。" : "Choose a local workspace first."}</p>}
            {unavailable && (
                <p>
                    {language === "zh"
                        ? "请先停止执行、在线领取与查看器，再重试。"
                        : "Stop execution, online polling and viewers before retrying."}
                </p>
            )}
        </section>
    );
}

/**
 * Cleanup results show only the limited counters and original command workspace returned by the trusted Agent, and a
 * refresh failure still keeps the completed result and warns not to replay this batch of maintenance.
 */
function RetentionOutcome({
    workspaceId,
    outcome,
    warning,
}: {
    workspaceId: string;
    outcome: LocalRetentionOutcome;
    warning: string;
}) {
    const { language } = useAppLocale();
    return (
        <div className="desktop-retention-result">
            <p>
                {language === "zh" ? "本批工作区" : "Workspace:"} <code>{workspaceId}</code>
            </p>
            <dl>
                <dt>{language === "zh" ? "已检查执行" : "Runs examined"}</dt>
                <dd>{outcome.examinedRuns}</dd>
                <dt>{language === "zh" ? "已清理原始证据" : "Runs with raw evidence retired"}</dt>
                <dd>{outcome.rawRetiredRuns}</dd>
                <dt>{language === "zh" ? "已清理执行元数据" : "Run metadata retired"}</dt>
                <dd>{outcome.metadataRetiredRuns}</dd>
                <dt>{language === "zh" ? "已清理资源包" : "Packages retired"}</dt>
                <dd>{outcome.bundlesRetired}</dd>
                <dt>{language === "zh" ? "保留或未满足条件" : "Retained or ineligible candidates"}</dt>
                <dd>{outcome.retained}</dd>
            </dl>
            <p>
                {outcome.hasMore
                    ? language === "zh"
                        ? "仍有后续候选，可核对后再次发起一批。"
                        : "More candidates remain; explicitly request another batch after checking."
                    : language === "zh"
                      ? "本批已结束；保留项不代表所有材料都已清除。"
                      : "This batch ended; retained candidates do not mean all data was cleared."}
            </p>
            {warning && <p>{warning}</p>}
        </div>
    );
}
