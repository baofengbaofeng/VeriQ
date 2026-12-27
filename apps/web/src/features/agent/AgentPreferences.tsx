import { AgentError } from "./feedback";
import { useAgentWorkspaceReadAccess } from "./sessions/workspace-read-access";
import { useId, useMemo, useState, useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Checkbox, Radio } from "@veriq/ui";
import { Puzzle } from "lucide-react";
import { Button, Field, IconButton } from "../../components";
import { ErrorState } from "../../components/ErrorState";
import { FormDialog } from "../../components/FormDialog";
import { useAction } from "../../components/ui";
import { request } from "../../transport/api";
import type { Workspace } from "../workspaces/adapters";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { CloudAgentAdapter } from "./adapters";
import { CloudAiAdapter } from "../ai/adapters";
import { ModelSettingsForm, useAgentSettings } from "./ModelSettings";
import { SkillLibrary, maxSelectedSkills, useWords } from "./SkillLibrary";

type Profile = {
    name: string;
    definition: string;
    prompt: string;
    autoAnalyze: boolean;
    autoReport: boolean;
    repositories: boolean;
    database: boolean;
    logs: boolean;
    defaultSkills: string[];
    revision: number;
};
const path = (w: string) => "/workspaces/" + w + "/agent/profile";
function useProfile(w: string, owner: string) {
    return useQuery({
        queryKey: ["workspace", w, "agent", owner, "profile"],
        queryFn: ({ signal }) => request<Profile>(path(w), "GET", undefined, signal),
        gcTime: 0,
    });
}
export function AgentPreferences({
    workspace,
    owner,
    signal: outer,
}: {
    workspace: Workspace;
    owner: string;
    signal?: AbortSignal;
}) {
    const { access, read } = useAgentWorkspaceReadAccess(workspace.id, owner, outer);
    const signal = useMemo(
        () =>
            read.status === "allowed"
                ? outer
                    ? AbortSignal.any([outer, read.controller.signal])
                    : read.controller.signal
                : undefined,
        [outer, read],
    );
    const denied = useCallback(
        (failure: unknown) => {
            if (signal && !signal.aborted) access.deny(read, failure);
        },
        [access, read, signal],
    );
    if (read.status === "denied") {
        const retry = async () => {
            try {
                await new CloudAgentAdapter(workspace.id).sessions(false, undefined, outer);
                if (!outer?.aborted) access.restore(read);
            } catch {
                /*
                 * Retain the denial until a directory read succeeds.
                 */
            }
        };
        return <AgentError error={read.error} retry={() => void retry()} />;
    }
    return signal ? (
        <AuthorizedPreferences workspace={workspace} owner={owner} signal={signal} denied={denied} />
    ) : null;
}

function AuthorizedPreferences({
    workspace,
    owner,
    signal,
    denied,
}: {
    workspace: Workspace;
    owner: string;
    signal: AbortSignal;
    denied: (failure: unknown) => void;
}) {
    const w = workspace.id,
        adapter = useMemo(() => new CloudAgentAdapter(w), [w]),
        providers = useMemo(() => new CloudAiAdapter(w), [w]);
    const permissionId = useId();
    const { settings, key } = useAgentSettings(workspace, owner, adapter, signal, denied);
    const [draft, setDraft] = useState<Profile>(),
        profile = useProfile(w, owner),
        p = draft ?? profile.data;
    const can = !workspace.archived && hasWorkspacePermission(workspace, "manage_workspace");
    const a = useAction(),
        t = useWords(),
        cache = useQueryClient();
    return (
        <div className="vq-agent-preferences vq-ai-generation-workbench vq-skills">
            <section className="vq-ai-request-group">
                <h3>{t("模型设置", "Model settings")}</h3>
                <p className="vq-ai-request-note">
                    {t(
                        "选择工作区默认模型和 Agent 对话使用的模型。",
                        "Choose the workspace default and the model used for Agent conversations.",
                    )}
                </p>
                <ModelSettingsForm
                    workspace={workspace}
                    owner={owner}
                    signal={signal}
                    adapter={adapter}
                    providers={providers}
                    settings={settings}
                    settingsKey={key}
                />
            </section>
            {profile.error && <ErrorState error={profile.error} retry={() => void profile.refetch()} />}
            {p && (
                <>
                    <section className="vq-ai-request-group">
                        <h3>{t("Agent 定义与分析权限", "Agent definition and analysis permissions")}</h3>
                        <p className="vq-ai-request-note">
                            {t(
                                "设置新对话的指令，并限制自动分析可使用的数据。",
                                "Set instructions for new conversations and control which data automated " +
                                    "analysis may use.",
                            )}
                        </p>
                        <Field
                            label={t("角色和职责", "Role and responsibilities")}
                            hint={t(
                                "描述 Agent 负责的任务和工作范围，最多 4000 个字符。",
                                "Describe the Agent’s tasks and scope in up to 4,000 characters.",
                            )}
                        >
                            <textarea
                                rows={5}
                                disabled={!can}
                                value={p.definition}
                                maxLength={4000}
                                onChange={(e) => setDraft({ ...p, definition: e.target.value })}
                            />
                        </Field>
                        <Field
                            label={t("默认提示词", "Default prompt")}
                            hint={t(
                                "新对话使用保存时的配置，历史对话保留原定义。请勿输入凭证。",
                                "New sessions use this configuration. Existing sessions keep their original " +
                                    "instructions. Do not include secrets.",
                            )}
                        >
                            <textarea
                                rows={5}
                                disabled={!can}
                                value={p.prompt}
                                maxLength={8000}
                                onChange={(e) => setDraft({ ...p, prompt: e.target.value })}
                            />
                        </Field>
                        <div className="vq-agent-permissions">
                            {(
                                [
                                    [
                                        "autoReport",
                                        "自动生成报告",
                                        "Generate reports automatically",
                                        "执行结束且结果可用后，自动生成该次执行的报告。",
                                        "Generate a run report when the run ends and its results are available.",
                                    ],
                                    [
                                        "autoAnalyze",
                                        "失败时自动分析（需要可用模型，可能产生费用）",
                                        "Analyze failures automatically (model charges may apply)",
                                        "需同时开启自动生成报告。执行失败、出错或结果不稳定时，尝试分析原因。",
                                        "Requires automatic reports. Request an analysis for failed, errored or " +
                                            "unstable runs.",
                                    ],
                                    [
                                        "logs",
                                        "允许向模型提供关联日志",
                                        "Allow correlated logs in model context",
                                        "仅在允许模型查看非敏感任务的相关日志片段时开启。",
                                        "Enable only if the model may read log excerpts from non-sensitive runs.",
                                    ],
                                    [
                                        "repositories",
                                        "允许向模型提供源码与知识库片段",
                                        "Allow repository excerpts in model context",
                                        "分析需要参考仓库内容时开启。请先确认相关片段可发送给模型。",
                                        "Enable if analysis requires repository context and the excerpts may be " +
                                            "sent to the model.",
                                    ],
                                    [
                                        "database",
                                        "允许向模型提供非敏感任务的数据库验证结论",
                                        "Allow database verdicts for non-sensitive runs",
                                        "需要模型结合数据库校验的通过或失败结果分析问题时开启。",
                                        "Enable to include pass or fail results from database checks in the analysis.",
                                    ],
                                ] as const
                            ).map(([k, zh, en, hintZh, hintEn]) => (
                                <div className="vq-ai-enabled-field" key={k}>
                                    <label className="vq-skills-line">
                                        <Checkbox
                                            aria-describedby={permissionId + k}
                                            checked={p[k]}
                                            disabled={!can}
                                            onChange={() => setDraft({ ...p, [k]: !p[k] })}
                                        />
                                        {t(zh, en)}
                                    </label>
                                    <span id={permissionId + k} className="vq-field-hint">
                                        {t(hintZh, hintEn)}
                                    </span>
                                </div>
                            ))}
                        </div>
                    </section>
                    {can && (
                        <section className="vq-ai-request-group">
                            <h3>{t("工作区技能", "Workspace skills")}</h3>
                            <p className="vq-ai-request-note">
                                {t(
                                    "为新对话选择最多 8 个默认技能版本，点击“保存 Agent 设置”后生效。",
                                    "Select up to eight default skill versions for new conversations, then save " +
                                        "Agent settings.",
                                )}
                            </p>
                            <SkillLibrary
                                workspace={w}
                                exportAllowed={canExportWorkspaceTable(workspace)}
                                manage
                                selected={p.defaultSkills}
                                onSelect={(defaultSkills) => setDraft({ ...p, defaultSkills })}
                            />
                            <div className="vq-agent-toolbar">
                                <Button
                                    disabled={a.busy || !draft || !p.name.trim()}
                                    onClick={(event) =>
                                        void a.submit(
                                            async (done) => {
                                                const saved = await request<Profile>(path(w), "PUT", p, signal);
                                                cache.setQueryData(["workspace", w, "agent", owner, "profile"], saved);
                                                setDraft(undefined);
                                                done(t("Agent 设置已保存", "Agent settings saved"));
                                            },
                                            { waitingFrom: event.currentTarget, signal, dismissible: false },
                                        )
                                    }
                                >
                                    {t("保存 Agent 设置", "Save Agent settings")}
                                </Button>
                            </div>
                        </section>
                    )}
                </>
            )}
        </div>
    );
}
export function SkillPicker({
    workspace,
    disabled,
    text,
    selected,
    change,
    onText,
}: {
    workspace: string;
    disabled?: boolean;
    text: string;
    selected?: string[];
    change: (next: string[] | undefined) => void;
    onText: (v: string) => void;
}) {
    const [open, set] = useState(false),
        t = useWords();
    const modeName = useId();
    const slash = /^\/[A-Za-z0-9_]*$/.test(text);
    const selection =
        selected === undefined ? t("继承会话默认值", "Session defaults") : selected.length || t("不使用", "None");
    const label = `${t("技能", "Skill")} · ${selection}`;
    return (
        <>
            <IconButton
                aria-label={label}
                tooltip={label}
                aria-haspopup="dialog"
                disabled={disabled}
                onClick={() => set(true)}
            >
                <Puzzle size={16} aria-hidden="true" />
            </IconButton>
            <FormDialog
                description={t("选择要在对话中引用的版本", "Choose versions to use in the conversation")}
                size="extra-wide"
                open={open || slash}
                title={t("选择技能", "Select skills")}
                onOpenChange={(v) => {
                    set(v);
                    if (!v && slash) onText("");
                }}
            >
                {(open || slash) && (
                    <div className="vq-skills vq-skill-picker">
                        <fieldset className="vq-skill-picker-modes" aria-label={t("技能使用方式", "Skill preferences")}>
                            <label>
                                <Radio
                                    name={modeName}
                                    checked={selected === undefined}
                                    onChange={() => change(undefined)}
                                />
                                {t("继承会话默认值", "Use session defaults")}
                            </label>
                            <label>
                                <Radio name={modeName} checked={selected?.length === 0} onChange={() => change([])} />
                                {t("不使用技能", "Use no skills")}
                            </label>
                            <span role="status">
                                {!!selected?.length &&
                                    `${t("已选版本", "Selected versions")} · ${selected.length} / ${maxSelectedSkills}`}
                            </span>
                        </fieldset>
                        <SkillLibrary
                            workspace={workspace}
                            selected={selected ?? []}
                            initial={slash ? text.slice(1) : ""}
                            onSelect={(ids) => {
                                change(ids);
                                if (slash) {
                                    onText("");
                                    set(true);
                                }
                            }}
                            onOutput={(output) => {
                                onText((slash ? "" : text) + "\n" + output);
                                set(false);
                            }}
                        />
                    </div>
                )}
            </FormDialog>
        </>
    );
}
