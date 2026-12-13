import { useContext, useState } from "react";
import { tx, useAppLocale } from "../../i18n/locale";
import { Spinner } from "../../components/Spinner";
import { ErrorState } from "../../components/ErrorState";
import { Button } from "../../components/Button";
import {
    AgentUserMessage,
    AgentReply,
    AgentReplyBody,
    AgentFollowUp,
    AgentComposer,
    AgentMessageInput,
    AgentSend,
    AgentContextCard,
    type FollowUpMode,
} from "../../features/agent/conversation/ConversationParts";
import { Markdown } from "../../features/agent/conversation/Markdown";
import {
    AgentAttachmentList,
    AgentAttachmentPicker,
    stageAgentAttachments,
    type StagedAgentAttachment,
} from "../../features/agent/attachments/Attachments";
import { ToolActivity } from "../../features/agent/conversation/ToolActivity";
import { Proposal, ActionReceipt } from "../../features/agent/conversation/Proposal";
import AssistantUiPresentation from "../../features/agent/conversation/AssistantUiPresentation";
import { AgentConversationPresentation, KeepElement } from "../../features/agent/conversation/presentation";
import "../../features/agent/agent.css";
import "../agent-forms/agent-panel.css";
import { usePreviewCopy } from "./copy";
import { useSampleState } from "./preview-state";

export type AgentPart =
    | "thread"
    | "user"
    | "reply"
    | "composer"
    | "picker"
    | "files"
    | "mode"
    | "send"
    | "context"
    | "steps"
    | "proposal"
    | "receipt";

function Messages({ part }: { part: AgentPart }) {
    const t = usePreviewCopy();
    const { state, reset } = useSampleState();
    if (state === "empty") return <p className="vq-agent-centered">{tx("No messages yet.")}</p>;
    if (part === "thread" && state === "loading") return <Spinner label={t("loadingState")} />;
    if (part === "thread" && state === "error")
        return <ErrorState error={new Error(t("historyError"))} retry={reset} />;
    return (
        <ol className="vq-agent-history" aria-label={tx("Conversation history")}>
            <li>
                {part !== "reply" && (
                    <AgentUserMessage ownerName={t("person")}>
                        <Markdown exportAllowed={false}>{t("demoQuestion")}</Markdown>
                    </AgentUserMessage>
                )}
                {part !== "user" && (
                    <AgentReply>
                        <AgentReplyBody
                            running={state === "busy" || state === "loading"}
                            exportAllowed={false}
                            reply={state === "normal" ? t("demoReply") : undefined}
                            partial={state === "busy" ? t("demoPartial") : undefined}
                            error={state === "error" ? t("replyError") : undefined}
                        />
                    </AgentReply>
                )}
            </li>
        </ol>
    );
}

function Draft({ part }: { part: AgentPart }) {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    const presentation = useContext(AgentConversationPresentation);
    const Frame = presentation?.Frame ?? KeepElement;
    const [text, setText] = useState("");
    const [mode, setMode] = useState<FollowUpMode>("AUTO");
    const [invalid, setInvalid] = useState(false);
    const [files, setFiles] = useState<StagedAgentAttachment[]>(() =>
        part === "files"
            ? stageAgentAttachments(
                  [],
                  [t("sampleReport"), t("sampleData"), t("sampleNotes")].map(
                      (name) => new File([t("exampleName")], name),
                  ),
                  false,
              )
            : [],
    );
    const disabled = state === "disabled" || state === "busy";
    const picker = (
        <AgentAttachmentPicker
            disabled={disabled}
            labeled={!!presentation}
            reattach={false}
            onAdd={(added) => {
                try {
                    setFiles(stageAgentAttachments(files, added, true));
                    setInvalid(false);
                } catch {
                    setInvalid(true);
                }
            }}
        />
    );
    const attachments = (
        <AgentAttachmentList
            compactDraft
            attachments={files}
            disabled={disabled}
            remove={(id) => setFiles((current) => current.filter((file) => file.id !== id))}
        />
    );
    const followUp = <AgentFollowUp value={mode} disabled={disabled} onChange={setMode} />;
    const canSend = !disabled && (part === "send" || !!text.trim() || !!files.length);
    const send = () => {
        if (!canSend || state === "error") return;
        setText("");
        setFiles([]);
        setInvalid(false);
    };
    const button = <AgentSend disabled={!canSend} labeled={!!presentation} />;
    if (part === "mode") return followUp;
    if (part === "files")
        return files.length && state !== "empty" ? attachments : <p role="status">{t("noAttachments")}</p>;
    return (
        <>
            {part === "picker" ? (
                <>
                    {picker}
                    {attachments}
                </>
            ) : part === "send" ? (
                <form
                    className="vq-preview-controls"
                    onSubmit={(event) => {
                        event.preventDefault();
                        send();
                    }}
                >
                    {button}
                </form>
            ) : (
                <Frame turns={[]} running={disabled} canSend={canSend} send={send}>
                    <div>
                        {part === "thread" && <Messages part="thread" />}
                        <AgentComposer
                            onSend={send}
                            attachments={picker}
                            actions={
                                <>
                                    {followUp}
                                    {button}
                                </>
                            }
                        >
                            {presentation && attachments}
                            <AgentMessageInput
                                disabled={disabled}
                                value={text}
                                onChange={(event) => {
                                    setText(event.target.value);
                                }}
                            />
                            {!presentation && attachments}
                        </AgentComposer>
                    </div>
                </Frame>
            )}
            {(invalid || state === "invalid") && <p role="alert">{t("fileProblem")}</p>}
            {state === "error" && part !== "thread" && <p role="alert">{t("sendError")}</p>}
        </>
    );
}

function AgentCard({ part }: { part: AgentPart }) {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    const [done, setDone] = useState(false);
    if (part === "context")
        return (
            <AgentContextCard
                summary={{
                    title: t("contextTitle"),
                    subtitle: t("sampleProduction"),
                    details: [
                        ["ID", "DEMO-08"],
                        [t("status"), t("ready")],
                    ],
                }}
            />
        );
    if (part === "steps")
        return (
            <ToolActivity
                steps={[
                    {
                        name: t("lookup"),
                        status: state === "loading" ? "RUNNING" : state === "error" ? "FAILED" : "SUCCEEDED",
                        summary:
                            state === "error"
                                ? t("queryError")
                                : state === "loading"
                                  ? t("demoPartial")
                                  : t("demoResult"),
                    },
                ]}
            />
        );
    if (part === "receipt")
        return <ActionReceipt receipt={{ type: "SAVE_PLAN", planId: "PLAN-08", planRevision: 3 }} />;
    if (done && state === "normal")
        return (
            <>
                <Button tone="ghost" onClick={() => setDone(false)}>
                    {t("restore")}
                </Button>
            </>
        );
    return (
        <Proposal
            proposal={{ type: "TRIGGER_PLAN", planId: "PLAN-08", planRevision: 3 }}
            delegationMode="MAIN"
            confirm={() => setDone(true)}
            disabled={state === "disabled"}
        />
    );
}

export default function AgentExample({ part, desktop }: { part: AgentPart; desktop: boolean }) {
    const { language } = useAppLocale();
    const Wrapper = desktop ? KeepElement : AssistantUiPresentation;
    return (
        <Wrapper>
            <div className={desktop ? "vq-agent" : "vq-agent vq-agent-panel-body"}>
                <div className="vq-agent-thread">
                    {part === "user" || part === "reply" ? (
                        <Messages part={part} />
                    ) : part === "context" || part === "steps" || part === "receipt" || part === "proposal" ? (
                        <AgentCard part={part} />
                    ) : (
                        <Draft key={part === "files" ? language : part} part={part} />
                    )}
                </div>
            </div>
        </Wrapper>
    );
}
