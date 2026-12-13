import { requirePresent } from "@veriq/contracts/required";
import { Tooltip } from "../../../components/Tooltip";
import { Spinner } from "../../../components/Spinner";
import { Button } from "../../../components";
import { ActionDialog } from "../../../components/ActionDialog";
import { hasWorkspacePermission } from "../../workspaces/workspace-access";
import { useConversationHistory } from "./useConversationHistory";
import { createPortal } from "react-dom";
/**
 * A single conversation has its own read/write and report cancellation boundary. It shows the server-recorded turn
 * order first, then fills in in-progress attempts from authoritative state after a re-read.
 */
import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { attachmentBatchCount } from "@veriq/contracts";
import { tx } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { Avatar, Select, SelectItem } from "../../../components";
import { ApiError } from "../../../transport/api";
import type { Workspace } from "../../workspaces/adapters";
import type { FormLauncher } from "../forms/workspace-forms";
import type { ReportAdapter } from "../../reports/adapters";
import { ToolActivity, type Step } from "./ToolActivity";
import { agentErrorCode, observeAgentRead, type AgentSchemas, type CloudAgentAdapter } from "../adapters";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { canExportWorkspaceTable } from "../../workspaces/workspace-access";
import { agentSubmission, clearAgentSubmission, pendingAgentConfirmationTarget } from "./retry";
import { originalAgentContext, type AgentContext, type AgentContextSummary } from "../domain-shortcut";
import type { AgentDraftAttachment } from "../draft-attachment";
import { AgentError, agentOperationError, agentProblem } from "../feedback";
import { useOperationFeedback } from "../../../components/operation-feedback";
import { copyForAudit, useUiAudit } from "../../audit/audit-context";
import { Proposal, ActionReceipt } from "./Proposal";
import { CapabilityCard } from "./CapabilityCard";
import { FormReceipts } from "../forms/FormReceipts";
import { RunCard, type ReportNavigation, type RunReference } from "../attachments/RunCard";
import { Link } from "react-router-dom";
import { resourceDetailHref } from "../../resources/resource-routes";
import { AgentRail } from "../sessions/AgentRail";
import { UuidText } from "@veriq/ui";
import { BackgroundTasks, taskStates, useAgentTasks } from "../tasks/BackgroundTasks";
import { Markdown } from "./Markdown";
import { agentConfirmation, canConfirmAgentAction } from "./confirmations";
import { useAgentReplyVisibility } from "./reply-visibility";
import { AgentConversationPresentation, KeepElement } from "./presentation";
import { AgentConversationMenu } from "./AgentConversationMenu";
import type { AgentNotificationTarget } from "../../notifications/model";
import {
    AgentAttachmentList,
    AgentAttachmentPicker,
    agentAttachmentMediaType,
    encodeAgentAttachments,
    stageAgentAttachments,
    type StagedAgentAttachment,
} from "../attachments/Attachments";

type Turn = AgentSchemas["AgentTurnDTO"];
const specialistNames = {
    TEST_DESIGN: "Test design specialist",
    EXECUTION_REPORT: "Execution report specialist",
    DEFECT_REPAIR: "Defect repair specialist",
} as const;
type Specialist = keyof typeof specialistNames;
type Progress = { domain: Specialist; status: "RUNNING" | "SUCCEEDED" | "FAILED" };
type LiveProgress = { turnId: string; states: Partial<Record<Specialist, Progress["status"]>> };

// Only this live stream has per-specialist events. A failed historical turn does not tell us which calls ran.
function SpecialistProgress({ turn, live }: { turn?: Turn; live?: LiveProgress }) {
    if (!turn) return null;
    const current = turn.id === live?.turnId ? live.states : undefined;
    return turn.routing?.domains.map((domain) => {
        if (domain === "GENERAL" || !Object.hasOwn(specialistNames, domain)) return null;
        const observed = current?.[domain];
        const state =
            turn.status === "COMPLETED"
                ? "SUCCEEDED"
                : turn.status === "FAILED" && observed === "RUNNING"
                  ? undefined
                  : observed;
        const label =
            state === "RUNNING"
                ? "Running"
                : state === "SUCCEEDED"
                  ? "Succeeded"
                  : state === "FAILED"
                    ? "Failed"
                    : turn.status === "FAILED"
                      ? "Turn failed"
                      : "Routed";
        return (
            <div key={domain}>
                <span>{tx(specialistNames[domain])}</span>
                <span data-state={state ?? "UNKNOWN"}>{tx(label)}</span>
            </div>
        );
    });
}

// When the same page reopens a session, the query cache may still show an old proposal; the pending-review denial
// stays in the retry scope until the new proposal actually displays.
const supersededTargets = new Map<string, string>();

// Refresh merges server records with just-completed requests: an earlier read does not overwrite a confirmed receipt
// or a just-obtained final turn.
function mergeTurns(loaded: Turn[], updates: Map<string, Turn>): Turn[] {
    const result = new Map<string, Turn>();
    for (const turn of loaded) {
        const local = updates.get(turn.id);
        if ((!local?.receipt || turn.receipt) && (local?.status === "RUNNING" || turn.status !== "RUNNING" || !local))
            result.set(turn.id, turn);
        else result.set(turn.id, local);
    }
    return [...result.values()];
}

// Keep each Run at its first mention, even when later turns add a dispatch decision or reference it again.
function runReferences(turns: Turn[]): (RunReference & { turnId: string })[] {
    const result = new Map<string, RunReference & { turnId: string }>();
    for (const turn of turns) {
        const receipt = turn.receipt && "runId" in turn.receipt ? turn.receipt : undefined;
        if (turn.relatedRunId && !result.has(turn.relatedRunId))
            result.set(turn.relatedRunId, { id: turn.relatedRunId, turnId: turn.id });
        if (receipt?.type === "TRIGGER_PLAN") {
            const turnId = result.get(receipt.runId)?.turnId ?? turn.id;
            result.set(receipt.runId, { id: receipt.runId, turnId, decision: receipt.decision });
        } else if (receipt && !result.has(receipt.runId)) {
            result.set(receipt.runId, { id: receipt.runId, turnId: turn.id });
        }
    }
    return [...result.values()];
}

/**
 * The current conversation mounts only after a separate effect establishes a fresh lifetime signal for it; any
 * unmounted conversation can recover results only through server history.
 */
export function Conversation({ parentSignal, ...props }: ConversationProps) {
    const signal = useRequestLifetime(parentSignal)?.signal;
    return signal ? <Thread {...props} signal={signal} /> : <Spinner label={tx("Loading VeriQ…")} />;
}

export interface ConversationDraft {
    text: string;
    editedContext?: AgentContext | null;
    delegationMode: AgentSchemas["AgentDelegationMode"];
    attachments: StagedAgentAttachment[];
    sourceAttachments?: AgentDraftAttachment[];
    reattach: boolean;
}

/**
 * Thread input is bounded jointly by the authorized workspace and selected session; the timeline, temporary input,
 * and reports belong to the same valid render generation.
 */
interface ConversationProps {
    workspace: Workspace;
    owner: string;
    sessionId: string;
    initialMessage: string;
    draftState?: { draft?: ConversationDraft };
    initialSourceAttachments?: AgentDraftAttachment[];
    context?: AgentContext;
    contextSummary?: AgentContextSummary;
    focusTurnId?: string;
    onReplyVisible?: (target: AgentNotificationTarget, signal: AbortSignal) => Promise<void>;
    adapter: CloudAgentAdapter;
    reports: Pick<ReportAdapter, "header" | "subscribeHeader">;
    parentSignal: AbortSignal;
    navigate: ReportNavigation;
    formLauncher?: FormLauncher;
    onReadDenied: (error: unknown) => void;
    onWorkspaceReadDenied: (error: unknown) => void;
    onArchived: () => void;
    modelConfigured: boolean;
    supportsImages: boolean | undefined;
    ownerName?: string;
    actionsHost?: HTMLElement | null;
    onRename?: () => void;
}

// This component receives only the valid signal owned by the current mount; roles and archive state control entries,
// and the server re-verifies all business authorization.
function Thread({
    workspace,
    owner,
    sessionId: id,
    initialMessage,
    draftState,
    initialSourceAttachments,
    context,
    contextSummary,
    focusTurnId,
    onReplyVisible,
    adapter,
    reports,
    signal,
    navigate,
    formLauncher,
    onReadDenied,
    onWorkspaceReadDenied,
    onArchived,
    modelConfigured,
    supportsImages,
    ownerName = "",
    actionsHost,
    onRename,
}: Omit<ConversationProps, "parentSignal"> & { signal: AbortSignal }) {
    const recordAudit = useUiAudit();
    const presentation = useContext(AgentConversationPresentation);
    const {
        Frame = KeepElement,
        Viewport = KeepElement,
        Composer = KeepElement,
        Input = "textarea",
    } = presentation ?? {};
    const [text, setText] = useState(() => draftState?.draft?.text ?? initialMessage);
    const [editedContext, setEditedContext] = useState(() => draftState?.draft?.editedContext);
    const draftContext = editedContext === undefined ? context : editedContext;
    const [delegationMode, setDelegationMode] = useState<AgentSchemas["AgentDelegationMode"]>(
        () => draftState?.draft?.delegationMode ?? "AUTO",
    );
    const { showFailure } = useOperationFeedback();
    const [attachments, setAttachments] = useState<StagedAgentAttachment[]>(() => draftState?.draft?.attachments ?? []);
    const [sourceAttachments, setSourceAttachments] = useState(
        () => draftState?.draft?.sourceAttachments ?? initialSourceAttachments ?? [],
    );
    const sourceSelections = sourceAttachments.map((attachment) => {
        const mediaType = agentAttachmentMediaType(attachment.name);
        return { ...attachment, mediaType, unavailable: !mediaType && !("requirementDocumentId" in attachment) };
    });
    const sendableSourceFiles = sourceSelections.filter((attachment) => !attachment.unavailable);
    const hasImageAttachments =
        attachments.some(({ mediaType }) => mediaType.startsWith("image/")) ||
        sendableSourceFiles.some(({ mediaType }) => mediaType?.startsWith("image/"));
    const attachmentCount = attachments.length + sourceAttachments.length;
    const [reattach, setReattach] = useState(() => draftState?.draft?.reattach ?? false);
    useLayoutEffect(() => {
        if (draftState && !signal.aborted) {
            draftState.draft = { text, editedContext, delegationMode, attachments, sourceAttachments, reattach };
        }
    }, [draftState, signal, text, editedContext, delegationMode, attachments, sourceAttachments, reattach]);
    const [operation, setOperation] = useState<"send" | "confirm" | "archive">();
    const [archiveOpen, setArchiveOpen] = useState(false);
    const [contextOpen, setContextOpen] = useState(false);
    const contextDetailsId = useId();
    const [copiedKey, setCopiedKey] = useState("");
    const mutation = useRef(false);
    const recovering = useRef<{ id: string; requestId: string; stopStream?: () => void }>();
    const messagesRef = useRef<HTMLDivElement>(null);
    const historyGesture = useRef(false);
    const historyRef = useRef<HTMLOListElement>(null);
    const [historyOffset, setHistoryOffset] = useState(0);
    const [focusedHistoryId, setFocusedHistoryId] = useState<string>();
    const autoScrolled = useRef(false);
    const requestedReply = useRef<HTMLDivElement>(null);
    const revealed = useRef<{ id: string; latest: string }>();
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const [updates, setUpdates] = useState(() => new Map<string, Turn>());
    const [streamText, setStreamText] = useState(() => new Map<string, string>());
    const [thinkingText, setThinkingText] = useState(() => new Map<string, string>());
    const [specialists, setSpecialists] = useState<LiveProgress>();
    const [streamSteps, setStreamSteps] = useState(() => new Map<string, Step[]>());
    const [openThinking, setOpenThinking] = useState(() => new Map<string, boolean>());
    const [completedRuns, setCompletedRuns] = useState(() => new Set<string>());
    const reconcileFormUntil = useRef(0);
    const retryKey = "veriq.agent.retry/" + JSON.stringify([owner, workspace.id, id]);
    const supersededTarget = supersededTargets.get(retryKey);
    const key = ["workspace", workspace.id, "agent", owner, "session", id];
    const cache = useQueryClient();
    const refreshTitles = useCallback(() => {
        if (signal.aborted) return;
        const scope = ["workspace", workspace.id, "agent", owner];
        void cache.invalidateQueries({ queryKey: [...scope, "session", id], exact: true });
        void cache.invalidateQueries({ queryKey: [...scope, "sessions", false] });
        void cache.invalidateQueries({ queryKey: [...scope, "session", id, "tasks"] });
    }, [cache, id, owner, signal, workspace.id]);
    const current = useQuery({
        queryKey: key,
        queryFn: ({ signal: request }) => {
            const active = AbortSignal.any([signal, request]);
            return observeAgentRead(adapter.session(id, active), active, onReadDenied);
        },
    });
    const history = useConversationHistory({
        queryKey: [...key, "turns"],
        queryFn: ({ pageParam, signal: request }) => {
            const active = AbortSignal.any([signal, request]);
            return observeAgentRead(adapter.turns(id, pageParam, active), active, onReadDenied);
        },
        refetchInterval: (query) => {
            // Closing the form panel may abort the browser wait, but the server transaction may still commit
            // later, so keep reading history at short intervals during the receipt reconciliation window.
            const remaining = reconcileFormUntil.current - Date.now();
            if (remaining > 0) return Math.max(250, Math.min(1500, remaining));
            const loaded = query.state.data?.items ?? [];
            return recovering.current || mergeTurns(loaded, updates).some((turn) => turn.status === "RUNNING")
                ? 2_000
                : false;
        },
    });
    const session = current.data;
    const sessionId = session?.id;
    const editable = !workspace.archived && !!session && !session.archived;
    const editor = hasWorkspacePermission(workspace, "edit");
    const plan = editable && editor && modelConfigured;
    const execute = editable && hasWorkspacePermission(workspace, "execute");
    const canStageDraft = !modelConfigured && editor;
    const focusedTurn = useQuery({
        queryKey: [...key, "focused-turn", focusTurnId],
        queryFn: ({ signal: qs }) =>
            observeAgentRead(
                adapter.turn(id, requirePresent(focusTurnId), AbortSignal.any([signal, qs])),
                signal,
                onReadDenied,
            ),
        enabled:
            !!focusTurnId &&
            current.isSuccess &&
            history.isSuccess &&
            history.data !== undefined &&
            !history.data.items.some((turn) => turn.id === focusTurnId),
        retry: false,
    });
    const currentTurns = history.data?.items ?? [];
    const turns = mergeTurns(
        focusedTurn.isSuccess && !currentTurns.some((turn) => turn.id === focusedTurn.data.id)
            ? [...currentTurns, focusedTurn.data].sort(
                  (left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
              )
            : currentTurns,
        updates,
    );
    const references = runReferences(turns);
    const focusedRun = references.filter((run) => !completedRuns.has(run.id)).at(-1);
    // A single page still renders with the original DOM. Multiple pages mount only visible turns, keeping the
    // focused turn, notification target, and the one turn that owns the live Run subscription.
    const virtualHistory = turns.length > 100;
    const historyWindow = useVirtualizer({
        count: turns.length,
        getScrollElement: () => messagesRef.current,
        getItemKey: (index) => turns[index].id,
        estimateSize: () => 320,
        scrollMargin: historyOffset,
        gap: 16,
        overscan: 6,
        anchorTo: "end",
        rangeExtractor: (range) => {
            const indexes = new Set(defaultRangeExtractor(range));
            for (const turnId of [focusTurnId, focusedHistoryId, focusedRun?.turnId]) {
                if (!turnId) continue;
                const index = turns.findIndex((turn) => turn.id === turnId);
                if (index >= 0) indexes.add(index);
            }
            return [...indexes].sort((left, right) => left - right);
        },
    });
    useLayoutEffect(() => {
        const list = historyRef.current;
        const scroll = messagesRef.current;
        if (!list || !scroll) return;
        const offset = list.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
        setHistoryOffset(offset);
    });
    const lastTurn = turns.at(-1);
    const lastTurnKey = lastTurn ? `${lastTurn.id}:${lastTurn.status}` : "";
    const targetReady =
        current.isSuccess && history.isSuccess && current.isFetchedAfterMount && history.isFetchedAfterMount;
    const focusedReply =
        targetReady && turns.some((turn) => turn.id === focusTurnId && turn.reply && turn.status === "COMPLETED");
    useAgentReplyVisibility({
        messages: messagesRef,
        workspaceId: workspace.id,
        sessionId: id,
        displayed: targetReady,
        signal,
        acknowledge: onReplyVisible,
    });

    // After authorized history loads, scroll to the current positioning target only once and synchronously focus the
    // reply; later re-renders and other streaming turns do not steal focus.
    useEffect(() => {
        const reply = requestedReply.current;
        if (!focusTurnId || !focusedReply || revealed.current?.id === focusTurnId || !reply || signal.aborted) return;
        revealed.current = { id: focusTurnId, latest: lastTurnKey };
        reply.scrollIntoView({ block: "nearest" });
        reply.focus({ preventScroll: true });
    }, [focusTurnId, focusedReply, lastTurnKey, signal]);
    const latest = turns.filter((turn) => turn.proposal && turn.status === "COMPLETED").at(-1);
    const running = turns.some((turn) => turn.status === "RUNNING");
    const clearStreamTurn = useCallback((turnId: string) => {
        for (const update of [setStreamText, setThinkingText]) {
            update((previous) => {
                const next = new Map(previous);
                next.delete(turnId);
                return next;
            });
        }
        setStreamSteps((previous) => {
            const next = new Map(previous);
            next.delete(turnId);
            return next;
        });
    }, []);
    const recovered = turns.find((turn) => turn.id === recovering.current?.id && turn.status !== "RUNNING");
    useEffect(() => {
        const active = recovering.current;
        if (signal.aborted || !recovered || recovered.id !== active?.id) return;
        recovering.current = undefined;
        clearAgentSubmission(retryKey, active.requestId);
        clearStreamTurn(recovered.id);
        setDelegationMode("AUTO");
        active.stopStream?.();
        if (recovered.status === "COMPLETED") refreshTitles();
    }, [clearStreamTurn, recovered, refreshTitles, retryKey, signal]);
    // When the latest message is added or changes state, scroll only the message area so the user sees the returned
    // content while the input and page position are preserved.
    useEffect(() => {
        const messages = messagesRef.current;
        if (!sessionId || !lastTurnKey || !messages || !history.atLatest) return;
        if (focusTurnId && (revealed.current?.id !== focusTurnId || revealed.current.latest === lastTurnKey)) return;
        if (presentation && autoScrolled.current) return;
        historyGesture.current = false;
        messages.scrollTo({ top: messages.scrollHeight, behavior: autoScrolled.current ? "smooth" : "instant" });
        autoScrolled.current = true;
    }, [focusTurnId, lastTurnKey, sessionId, history.atLatest, presentation]);
    const rail = useContext(AgentRail);
    const tasks = useAgentTasks({
        pinned: !!rail,
        runIds: references.map((run) => run.id),
        owner,
        workspaceId: workspace.id,
        sessionId: id,
        adapter,
        signal,
        onReadDenied,
        enabled: sessionId === id && current.isSuccess,
    });
    const phrase = agentConfirmation(text);
    const isConfirmation = !!phrase;
    const contextLabel = draftContext?.requirementDocumentId
        ? "Requirement revision"
        : draftContext?.runId
          ? "Report run ID"
          : draftContext?.defectId
            ? "Defect ID"
            : undefined;
    const contextId = draftContext?.requirementDocumentId ?? draftContext?.runId ?? draftContext?.defectId;
    // Authoritative reads, such as the confirmation entry after an explicit denial, show the reviewable new proposal;
    // on remount, the cache cannot lift the gate before this read completes.
    const reviewable =
        !!latest &&
        latest.id !== supersededTarget &&
        (!supersededTarget || (current.isSuccess && history.isSuccess && history.isFetchedAfterMount)) &&
        history.atLatest &&
        currentTurns.some((turn) => turn.id === latest.id);
    useEffect(() => {
        if (
            !signal.aborted &&
            !operation &&
            reviewable &&
            supersededTarget &&
            supersededTargets.get(retryKey) === supersededTarget
        ) {
            supersededTargets.delete(retryKey);
        }
    }, [operation, retryKey, reviewable, signal, supersededTarget]);
    const proposalType = latest?.proposal?.type;
    const allowed = (kind?: AgentSchemas["AgentProposal"]["type"]) =>
        editable && canConfirmAgentAction(workspace, kind);
    const mayConfirmText = reviewable && !!proposalType && allowed(proposalType) && !!phrase?.(proposalType);
    const pendingTarget = pendingAgentConfirmationTarget(retryKey);
    const pendingType = pendingTarget ? turns.find((turn) => turn.id === pendingTarget)?.proposal?.type : undefined;
    const canRetryConfirmation = allowed(pendingType);
    const canReviewProposal = canRetryConfirmation || allowed(proposalType);
    const canSend = isConfirmation
        ? !attachmentCount && (mayConfirmText || (pendingType && canRetryConfirmation && phrase(pendingType)))
        : plan &&
          (!hasImageAttachments || supportsImages !== undefined) &&
          (!!text.trim() || !!attachments.length || !!sendableSourceFiles.length);
    const busy = !!operation || running;

    // After learning the run's terminal state from the snapshot, reallocate the live subscription slot; do not mistake
    // a successful report read or queued work for run completion.
    const reportTerminal = useCallback((runId: string, finished: boolean) => {
        setCompletedRuns((known) => {
            if (known.has(runId) === finished) return known;
            const next = new Set(known);
            if (finished) next.add(runId);
            else next.delete(runId);
            return next;
        });
    }, []);

    const refresh = () => Promise.all([current.refetch(), history.refetch()]);

    // Synchronously occupy this session's request slot before writing, shared by send and confirm. After a session
    // switch, old receipts are read only from restored history.
    async function act(kind: NonNullable<typeof operation>, action: () => Promise<void>) {
        if (mutation.current || signal.aborted) return;
        mutation.current = true;
        setOperation(kind);
        try {
            await action();
        } catch (failure) {
            if (!signal.aborted) {
                // A write may lose only edit or execute capability; except for explicit account invalidation, the new
                // read result still decides whether the conversation is visible.
                if (agentErrorCode(failure) === "AUTHENTICATION_REQUIRED") {
                    onWorkspaceReadDenied(failure);
                } else {
                    showFailure(agentOperationError(failure), inputRef.current);
                    void refresh();
                }
            }
        } finally {
            mutation.current = false;
            if (!signal.aborted) setOperation(undefined);
        }
    }

    const receive = (turn: Turn) => {
        signal.throwIfAborted();
        setUpdates((previous) => new Map(previous).set(turn.id, turn));
        if (turn.status === "COMPLETED") refreshTitles();
        // After receiving a turn, request the server's latest history page again; older turns loaded by scrolling up
        // remain in the current message area.
        void history.refetch();
    };

    // When the network outcome is unknown, a retry of the same text reuses the same request ID; after receiving the
    // persisted turn, clear the ID so later input starts a new request.
    function submitText(
        messageText: string,
        opts: { confirmation: boolean; expectedProposalId?: string },
        files: StagedAgentAttachment[] = [],
        messageContext = draftContext,
        sourceFiles: AgentDraftAttachment[] = [],
    ) {
        if (
            (!opts.confirmation && !modelConfigured) ||
            (!messageText.trim() && !files.length && !sourceFiles.length) ||
            busy
        )
            return;
        void act("send", async () => {
            const downloads: File[] = [];
            const requirementAttachmentIds: string[] = [];
            for (const file of sourceFiles) {
                if ("download" in file) downloads.push(await file.download(signal));
                else if (file.requirementDocumentId === messageContext?.requirementDocumentId) {
                    requirementAttachmentIds.push(file.id);
                }
            }
            const allFiles = downloads.length
                ? stageAgentAttachments(files, downloads, supportsImages === true)
                : files;
            const attachments = await encodeAgentAttachments(allFiles, signal);
            const data = await agentSubmission(
                retryKey,
                messageText,
                {
                    ...opts,
                    attachments,
                    requirementAttachmentIds:
                        !opts.confirmation && messageContext?.requirementDocumentId
                            ? requirementAttachmentIds
                            : undefined,
                    context: opts.confirmation ? undefined : messageContext,
                    delegationMode: opts.confirmation || delegationMode === "AUTO" ? undefined : delegationMode,
                },
                signal,
            );
            // Confirming a proposal uses ordinary submission to handle a superseded-proposal response, while ordinary
            // messages use SSE to display this turn's reply incrementally.
            if (opts.confirmation) {
                const reviewed = turns.find((turn) => turn.id === data.expectedProposalId)?.proposal?.type;
                if (!reviewed || !allowed(reviewed) || !agentConfirmation(messageText)?.(reviewed))
                    throw new Error("AGENT_CONFIRM_TARGET_REQUIRED");
                const turn = await adapter.submit(id, data, signal).catch(async (failure: unknown) => {
                    if (
                        signal.aborted ||
                        !data.expectedProposalId ||
                        agentErrorCode(failure) !== "AGENT_PROPOSAL_SUPERSEDED"
                    ) {
                        throw failure;
                    }
                    // Settle only the submission ID explicitly denied for the current generation. Keep the input and
                    // wait for a normal refresh; later confirmation is still sent by the user explicitly.
                    clearAgentSubmission(retryKey, data.requestId);
                    supersededTargets.set(retryKey, data.expectedProposalId);
                    showFailure(agentOperationError(failure), inputRef.current);
                    await refresh();
                });
                if (!turn) return;
                signal.throwIfAborted();
                clearAgentSubmission(retryKey, data.requestId);
                setDelegationMode("AUTO");
                setText("");
                setEditedContext(undefined);
                receive(turn);
                return;
            }
            await streamTurn(data);
        });
    }

    // A start frame confirms a saved turn ID. When delivery stops before the final frame, read that turn
    // instead of reporting a failed submission or sending the message again.
    async function streamTurn(data: AgentSchemas["AgentTurnSubmit"]) {
        const response = await adapter.submitStream(id, data, signal);
        if (!response.body) throw new Error("Agent stream is unavailable.");
        const reader = response.body
            .pipeThrough(new TextDecoderStream())
            .pipeThrough(new EventSourceParserStream({ maxBufferSize: 32 * 1024 * 1024, onError: "terminate" }))
            .getReader();
        const stopStream = () => void reader.cancel().catch(() => undefined);
        let turnId = "";
        try {
            while (!signal.aborted) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value.event === "start") {
                    const turn = JSON.parse(value.data) as Turn;
                    turnId = turn.id;
                    signal.throwIfAborted();
                    setText("");
                    setEditedContext(undefined);
                    setAttachments([]);
                    setSourceAttachments([]);
                    setReattach(false);
                    recovering.current = { id: turn.id, requestId: data.requestId, stopStream };
                    receive(turn);
                } else if (value.event === "thinking") {
                    const { text } = JSON.parse(value.data) as { text: string };
                    setThinkingText((previous) => {
                        const next = new Map(previous);
                        next.set(turnId, (next.get(turnId) ?? "") + text);
                        return next;
                    });
                } else if (value.event === "specialist" && turnId && rail) {
                    const progress = JSON.parse(value.data) as Progress;
                    if (
                        !Object.hasOwn(specialistNames, progress.domain) ||
                        !["RUNNING", "SUCCEEDED", "FAILED"].includes(progress.status)
                    )
                        continue;
                    setSpecialists((previous) => ({
                        turnId,
                        states: {
                            ...(previous?.turnId === turnId ? previous.states : {}),
                            [progress.domain]: progress.status,
                        },
                    }));
                } else if (value.event === "step") {
                    const step = JSON.parse(value.data) as Step;
                    setStreamSteps((previous) => {
                        const next = new Map(previous);
                        const list = [...(next.get(turnId) ?? [])];
                        const index = list.findIndex((entry) => entry.id === step.id);
                        if (index >= 0) list[index] = step;
                        else list.push(step);
                        next.set(turnId, list);
                        return next;
                    });
                } else if (value.event === "delta") {
                    const { text } = JSON.parse(value.data) as { text: string };
                    setStreamText((previous) => {
                        const next = new Map(previous);
                        next.set(turnId, (next.get(turnId) ?? "") + text);
                        return next;
                    });
                } else if (value.event === "done") {
                    const turn = JSON.parse(value.data) as Turn;
                    signal.throwIfAborted();
                    if (turn.status === "RUNNING") {
                        recovering.current = { id: turn.id, requestId: data.requestId };
                    } else {
                        recovering.current = undefined;
                        clearAgentSubmission(retryKey, data.requestId);
                    }
                    setDelegationMode("AUTO");
                    setText("");
                    setEditedContext(undefined);
                    setAttachments([]);
                    setSourceAttachments([]);
                    setReattach(false);
                    clearStreamTurn(turn.id);
                    receive(turn);
                    return;
                } else if (value.event === "error") {
                    const { code } = JSON.parse(value.data) as { code: string };
                    signal.throwIfAborted();
                    throw new ApiError(code, agentProblem(code), 0, "");
                }
            }
        } catch (failure) {
            if (!turnId || signal.aborted || agentErrorCode(failure) === "AUTHENTICATION_REQUIRED") throw failure;
        } finally {
            stopStream();
            reader.releaseLock();
        }
        if (signal.aborted) return;
        if (!turnId) throw new Error("Agent stream ended before acknowledging the message.");
        if (recovering.current?.requestId !== data.requestId) return;
        const check = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        try {
            const turn = await observeAgentRead(adapter.turn(id, turnId, check), check, onReadDenied);
            if (recovering.current?.requestId === data.requestId) receive(turn);
        } catch {
            // A temporarily unavailable detail leaves the accepted turn under the history poll.
            void history.refetch();
        }
    }

    function send() {
        if (!canSend || busy) return;
        if (hasImageAttachments && supportsImages === false) {
            showFailure(agentOperationError(new Error("AGENT_IMAGE_UNSUPPORTED")), inputRef.current);
            return;
        }
        if (presentation && messagesRef.current) {
            historyGesture.current = false;
            messagesRef.current.scrollTo({ top: messagesRef.current.scrollHeight, behavior: "instant" });
        }
        const expectedProposalId = isConfirmation && mayConfirmText ? latest?.id : undefined;
        submitText(
            text.trim() ? text : "",
            { confirmation: isConfirmation, expectedProposalId },
            attachments,
            draftContext,
            sendableSourceFiles,
        );
    }

    // Restore explicit context with the saved body. Historical attachment bytes still require a fresh selection.
    function editMessage(turn: Turn) {
        if (signal.aborted) return;
        setText(turn.attachmentOnly ? "" : turn.text);
        setEditedContext(originalAgentContext(turn.routing));
        setAttachments([]);
        setSourceAttachments([]);
        setReattach(!!(turn.attachmentDetails ?? turn.attachments)?.length);
        inputRef.current?.focus({ preventScroll: true });
    }

    function regenerate(turn: Turn) {
        if (!modelConfigured || busy || signal.aborted) return;
        if ((turn.attachmentDetails ?? turn.attachments)?.length) {
            editMessage(turn);
            return;
        }
        clearAgentSubmission(retryKey);
        const originalContext = originalAgentContext(turn.routing);
        submitText(
            turn.text,
            { confirmation: false },
            [],
            originalContext === undefined ? (context ?? null) : originalContext,
        );
    }

    function addFiles(files: File[]) {
        if (!files.length || signal.aborted || busy) return;
        try {
            if (attachmentCount + files.length > attachmentBatchCount) throw new Error("AGENT_ATTACHMENT_LIMIT");
            setAttachments(stageAgentAttachments(attachments, files, supportsImages !== false));
            setReattach(false);
        } catch (failure) {
            showFailure(agentOperationError(failure), inputRef.current);
        }
    }

    async function copyText(key: string, value: string) {
        try {
            await copyForAudit(recordAudit, "copyAgentReply", value, workspace.id);
            setCopiedKey(key);
            setTimeout(() => setCopiedKey(""), 1500);
        } catch {
            // Show the brief copy notice only after the clipboard write succeeds; when the browser denies access, keep
            // the current conversation content and let the user continue.
        }
    }

    // A title from the authorized list cannot substitute for the detail read; a new session mounts private body and
    // actions only after both details and history have arrived.
    if (!session || !history.data) {
        return (
            <article className="vq-agent-thread">
                <AgentError error={history.error ?? current.error} retry={() => void refresh()} />
                {(current.isFetching || history.isFetching) && (
                    <Spinner label={tx("Loading VeriQ…")} className="vq-agent-thread-loading" />
                )}
            </article>
        );
    }

    const exportAllowed = canExportWorkspaceTable(workspace) && !signal.aborted;
    const messages = (
        <>
            <AgentError error={history.error ?? current.error} retry={() => void refresh()} />
            {focusTurnId &&
                !focusedReply &&
                targetReady &&
                (focusedTurn.isFetching ? (
                    <Spinner label={tx("Loading requested reply…")} size="compact" />
                ) : (
                    <p role="alert">{tx("The requested Agent reply is no longer available.")}</p>
                ))}
            {history.isSuccess && turns.length === 0 && !(presentation && contextId) && (
                <p className="vq-agent-centered">{tx("No messages yet.")}</p>
            )}
            <ol
                ref={historyRef}
                className="vq-agent-history"
                aria-label={tx("Conversation history")}
                data-virtual={virtualHistory || undefined}
                style={virtualHistory ? { height: historyWindow.getTotalSize() } : undefined}
                onBlur={(event) => {
                    if (!event.relatedTarget || !event.currentTarget.contains(event.relatedTarget))
                        setFocusedHistoryId(undefined);
                }}
            >
                {(virtualHistory
                    ? historyWindow
                          .getVirtualItems()
                          .map(({ index, start }) => ({ index, start: start - historyOffset }))
                    : turns.map((_turn, index) => ({ index, start: undefined }))
                ).map(({ index, start }) => {
                    const turn = turns[index];
                    const inProgress = turn.status === "RUNNING";
                    const partial = inProgress ? streamText.get(turn.id) : undefined;
                    const thinking = (inProgress ? thinkingText.get(turn.id) : undefined) ?? turn.thinking;
                    const thinkingOpen = openThinking.get(turn.id) ?? turn.status === "RUNNING";
                    const thinkingId = `vq-agent-summary-${turn.id}`;
                    const steps: Step[] = (inProgress ? streamSteps.get(turn.id) : undefined) ?? turn.steps ?? [];
                    const confirm =
                        reviewable && turn.id === latest?.id && !turn.receipt && allowed(turn.proposal?.type);
                    return (
                        <li
                            key={turn.id}
                            ref={historyWindow.measureElement}
                            data-index={index}
                            data-last-turn={index === turns.length - 1 || undefined}
                            aria-posinset={virtualHistory ? index + 1 : undefined}
                            aria-setsize={virtualHistory ? turns.length : undefined}
                            style={start === undefined ? undefined : { transform: `translateY(${start}px)` }}
                            onFocus={() => setFocusedHistoryId(turn.id)}
                        >
                            <div className="vq-agent-user">
                                <div className="vq-agent-user-content">
                                    <span className="vq-agent-user-name">{ownerName}</span>
                                    <div className="vq-agent-user-text">
                                        {turn.text && !turn.attachmentOnly && (
                                            <Markdown exportAllowed={exportAllowed}>{turn.text}</Markdown>
                                        )}
                                        <AgentAttachmentList
                                            historyPath={
                                                `/api/v1/workspaces/${workspace.id}/agent/sessions/${id}` +
                                                `/turns/${turn.id}/attachments`
                                            }
                                            saveOriginal={
                                                adapter.saveOriginal &&
                                                ((attachmentId, trigger) => {
                                                    void requirePresent(adapter.saveOriginal)
                                                        .call(adapter, id, turn.id, attachmentId)
                                                        .catch((error: unknown) => {
                                                            if (!signal.aborted)
                                                                showFailure(agentOperationError(error), trigger);
                                                        });
                                                })
                                            }
                                            attachments={turn.attachmentDetails ?? turn.attachments ?? []}
                                        />
                                    </div>
                                </div>
                                <Avatar name={ownerName} size={32} />
                            </div>
                            <div className="vq-agent-msg-actions vq-agent-msg-actions-user">
                                <button
                                    type="button"
                                    aria-label={tx("Copy message")}
                                    disabled={!turn.text || turn.attachmentOnly}
                                    onClick={() => void copyText(`${turn.id}-user`, turn.text)}
                                >
                                    {copiedKey === `${turn.id}-user` ? (
                                        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none">
                                            <path
                                                d="M20 6L9 17l-5-5"
                                                stroke="currentColor"
                                                strokeWidth="1.5"
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                            />
                                        </svg>
                                    ) : (
                                        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none">
                                            <rect
                                                x="9"
                                                y="9"
                                                width="13"
                                                height="13"
                                                rx="2"
                                                stroke="currentColor"
                                                strokeWidth="1.5"
                                            />
                                            <path
                                                d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"
                                                stroke="currentColor"
                                                strokeWidth="1.5"
                                            />
                                        </svg>
                                    )}
                                </button>
                                {modelConfigured && (
                                    <button
                                        type="button"
                                        aria-label={tx("Edit message")}
                                        onClick={() => editMessage(turn)}
                                    >
                                        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24">
                                            <use href={`${icons}#edit`} />
                                        </svg>
                                    </button>
                                )}
                            </div>
                            {(turn.reply ||
                                turn.status === "RUNNING" ||
                                turn.errorCode ||
                                (turn.workspaceForm && formLauncher)) && (
                                <>
                                    <div className="vq-agent-reply">
                                        <span className="vq-agent-avatar" aria-hidden="true">
                                            <svg aria-hidden="true" width="16" height="16">
                                                <use href={`${icons}#robot`} />
                                            </svg>
                                        </span>
                                        <div className="vq-agent-reply-content">
                                            <span className="vq-agent-reply-name">{tx("Agent")}</span>
                                            {thinking && (
                                                <div className="vq-agent-thinking">
                                                    <button
                                                        type="button"
                                                        className="vq-agent-thinking-summary"
                                                        aria-expanded={thinkingOpen}
                                                        aria-controls={thinkingId}
                                                        onClick={() =>
                                                            setOpenThinking((previous) =>
                                                                new Map(previous).set(turn.id, !thinkingOpen),
                                                            )
                                                        }
                                                    >
                                                        <svg
                                                            aria-hidden="true"
                                                            width="12"
                                                            height="12"
                                                            viewBox="0 0 24 24"
                                                            fill="none"
                                                            className="vq-agent-thinking-chevron"
                                                            data-open={thinkingOpen}
                                                        >
                                                            <path
                                                                d="M9 18l6-6-6-6"
                                                                stroke="currentColor"
                                                                strokeWidth="2"
                                                                strokeLinecap="round"
                                                                strokeLinejoin="round"
                                                            />
                                                        </svg>
                                                        {tx("Reasoning summary")}
                                                        {turn.status === "RUNNING" && (
                                                            <span className="vq-agent-spinner" aria-hidden="true" />
                                                        )}
                                                    </button>
                                                    <div
                                                        id={thinkingId}
                                                        className="vq-agent-thinking-body"
                                                        hidden={!thinkingOpen}
                                                    >
                                                        {thinking}
                                                    </div>
                                                </div>
                                            )}
                                            {steps.length > 0 && <ToolActivity steps={steps} />}
                                            {turn.reply && (
                                                <div
                                                    className="vq-agent-reply-body vq-agent-assistant-text"
                                                    data-agent-reply={turn.status === "COMPLETED" ? turn.id : undefined}
                                                    ref={turn.id === focusTurnId ? requestedReply : undefined}
                                                    tabIndex={turn.id === focusTurnId ? -1 : undefined}
                                                >
                                                    <Markdown exportAllowed={exportAllowed}>{turn.reply}</Markdown>
                                                </div>
                                            )}
                                            {turn.status === "RUNNING" && partial && (
                                                <p
                                                    className="vq-agent-reply-body vq-agent-assistant-text"
                                                    role="status"
                                                >
                                                    {partial}
                                                    <span className="vq-agent-cursor" aria-hidden="true" />
                                                </p>
                                            )}
                                            {turn.status === "RUNNING" && !partial && (
                                                <Spinner label={tx("Thinking…")} size="compact" />
                                            )}
                                            {turn.errorCode && (
                                                <p className="vq-agent-reply-body" role="alert">
                                                    {agentProblem(turn.errorCode)}
                                                </p>
                                            )}
                                            {turn.workspaceForm && formLauncher && (
                                                <CapabilityCard
                                                    key={turn.workspaceForm.capability}
                                                    card={turn.workspaceForm}
                                                    sessionId={id}
                                                    turnId={turn.id}
                                                    workspaceId={workspace.id}
                                                    signal={signal}
                                                    launcher={formLauncher}
                                                    authorize={(current) =>
                                                        adapter.getAgentWorkspaceForm(id, turn.id, current)
                                                    }
                                                    onClose={() => {
                                                        reconcileFormUntil.current = Date.now() + 4500;
                                                        void history.refetch();
                                                    }}
                                                />
                                            )}
                                        </div>
                                    </div>
                                    {(turn.reply || turn.errorCode || (plan && turn.status === "FAILED")) && (
                                        <div className="vq-agent-msg-actions vq-agent-msg-actions-agent">
                                            <button
                                                type="button"
                                                aria-label={tx("Copy message")}
                                                onClick={() =>
                                                    void copyText(
                                                        `${turn.id}-agent`,
                                                        turn.reply ??
                                                            (turn.errorCode ? agentProblem(turn.errorCode) : ""),
                                                    )
                                                }
                                            >
                                                {copiedKey === `${turn.id}-agent` ? (
                                                    <svg
                                                        aria-hidden="true"
                                                        width="14"
                                                        height="14"
                                                        viewBox="0 0 24 24"
                                                        fill="none"
                                                    >
                                                        <path
                                                            d="M20 6L9 17l-5-5"
                                                            stroke="currentColor"
                                                            strokeWidth="1.5"
                                                            strokeLinecap="round"
                                                            strokeLinejoin="round"
                                                        />
                                                    </svg>
                                                ) : (
                                                    <svg
                                                        aria-hidden="true"
                                                        width="14"
                                                        height="14"
                                                        viewBox="0 0 24 24"
                                                        fill="none"
                                                    >
                                                        <rect
                                                            x="9"
                                                            y="9"
                                                            width="13"
                                                            height="13"
                                                            rx="2"
                                                            stroke="currentColor"
                                                            strokeWidth="1.5"
                                                        />
                                                        <path
                                                            d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"
                                                            stroke="currentColor"
                                                            strokeWidth="1.5"
                                                        />
                                                    </svg>
                                                )}
                                            </button>
                                            {modelConfigured && turn.reply && (
                                                <button
                                                    type="button"
                                                    aria-label={tx("Regenerate message")}
                                                    disabled={busy}
                                                    onClick={() => regenerate(turn)}
                                                >
                                                    <svg
                                                        aria-hidden="true"
                                                        width="14"
                                                        height="14"
                                                        viewBox="0 0 24 24"
                                                        fill="none"
                                                    >
                                                        <polyline
                                                            points="23 4 23 10 17 10"
                                                            stroke="currentColor"
                                                            strokeWidth="1.5"
                                                            strokeLinecap="round"
                                                            strokeLinejoin="round"
                                                        />
                                                        <path
                                                            d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"
                                                            stroke="currentColor"
                                                            strokeWidth="1.5"
                                                            strokeLinecap="round"
                                                            strokeLinejoin="round"
                                                        />
                                                    </svg>
                                                </button>
                                            )}
                                            {plan && turn.status === "FAILED" && (
                                                <button
                                                    type="button"
                                                    aria-label={tx("Retry message")}
                                                    disabled={busy}
                                                    onClick={() => regenerate(turn)}
                                                >
                                                    <svg
                                                        aria-hidden="true"
                                                        width="14"
                                                        height="14"
                                                        viewBox="0 0 24 24"
                                                        fill="none"
                                                    >
                                                        <polyline
                                                            points="1 4 1 10 7 10"
                                                            stroke="currentColor"
                                                            strokeWidth="1.5"
                                                            strokeLinecap="round"
                                                            strokeLinejoin="round"
                                                        />
                                                        <path
                                                            d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"
                                                            stroke="currentColor"
                                                            strokeWidth="1.5"
                                                            strokeLinecap="round"
                                                            strokeLinejoin="round"
                                                        />
                                                    </svg>
                                                </button>
                                            )}
                                        </div>
                                    )}
                                </>
                            )}
                            {turn.workspaceFormReceipts && <FormReceipts items={turn.workspaceFormReceipts} />}
                            {turn.proposal && (
                                <Proposal
                                    proposal={turn.proposal}
                                    delegationMode={turn.delegationMode}
                                    disabled={busy}
                                    confirm={
                                        confirm
                                            ? () =>
                                                  void act("confirm", async () =>
                                                      receive(await adapter.confirm(id, turn.id, signal)),
                                                  )
                                            : undefined
                                    }
                                />
                            )}
                            {turn.receipt && <ActionReceipt receipt={turn.receipt} />}
                            {rail &&
                                turn.receipt &&
                                (turn.receipt.type === "SAVE_RESOURCE_DRAFTS"
                                    ? turn.receipt.items
                                    : turn.receipt.type === "SAVE_RESOURCE_DRAFT"
                                      ? [turn.receipt]
                                      : []
                                ).map((item) => (
                                    <div key={item.resourceId} className="vq-agent-message-actions">
                                        <Link
                                            className="vq-btn vq-btn-ghost"
                                            to={resourceDetailHref(item.kind, workspace.id, item.resourceId)}
                                        >
                                            {tx("Open resource")} · {item.kind}
                                        </Link>
                                    </div>
                                ))}
                            {references
                                .filter((run) => run.turnId === turn.id)
                                .map((run) => (
                                    <RunCard
                                        key={run.id}
                                        workspaceId={workspace.id}
                                        owner={owner}
                                        run={run}
                                        reports={reports}
                                        signal={signal}
                                        onWorkspaceReadDenied={onWorkspaceReadDenied}
                                        focused={run.id === focusedRun?.id}
                                        navigate={navigate}
                                        reportTerminal={reportTerminal}
                                        follow={
                                            editable && tasks.canFollow(run.id) ? () => tasks.follow(run.id) : undefined
                                        }
                                        analyze={
                                            plan && tasks.canFollow(run.id)
                                                ? () => tasks.follow(run.id, true)
                                                : undefined
                                        }
                                        followingBusy={tasks.busy}
                                    />
                                ))}
                        </li>
                    );
                })}
            </ol>
        </>
    );
    const toolbar = presentation ? (
        <AgentConversationMenu
            onRename={onRename}
            onRefresh={() => void refresh()}
            onArchive={() => setArchiveOpen(true)}
            refreshing={current.isFetching || history.isFetching}
            busy={busy}
            tasks={tasks}
            editable={editable}
            canReadAnalysis={editor}
        />
    ) : (
        <>
            {editable && (
                <Tooltip content={tx("Archive conversation")}>
                    <button
                        type="button"
                        className="vq-workspace-icon"
                        disabled={busy}
                        aria-label={tx("Archive conversation")}
                        onClick={() => setArchiveOpen(true)}
                    >
                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                            <use href={`${icons}#archive`} />
                        </svg>
                    </button>
                </Tooltip>
            )}
            <Tooltip content={tx("Refresh conversation")}>
                <button
                    type="button"
                    className="vq-workspace-icon"
                    aria-label={tx("Refresh conversation")}
                    disabled={current.isFetching || history.isFetching}
                    onClick={() => void refresh()}
                >
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                        <path
                            d="M20 7v5h-5M4 17v-5h5M6.1 6.1A8 8 0 0 1 20 12M4 12a8 8 0 0 0 13.9 5.9"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                        />
                    </svg>
                </button>
            </Tooltip>
            <BackgroundTasks tasks={tasks} editable={editable} canReadAnalysis={editor} />
        </>
    );
    const followLatest =
        history.atLatest &&
        (!focusTurnId || (revealed.current?.id === focusTurnId && revealed.current.latest !== lastTurnKey));
    const draftAttachments = attachmentCount > 0 && (
        <AgentAttachmentList
            attachments={[...attachments, ...sourceSelections]}
            compactDraft={!!presentation}
            remove={(id) => {
                setAttachments((files) => files.filter((file) => file.id !== id));
                setSourceAttachments((files) => files.filter((file) => file.id !== id));
            }}
            disabled={busy}
        />
    );
    return (
        <Frame turns={turns} running={busy} canSend={Boolean(canSend) && !busy} send={send}>
            <article className="vq-agent-thread">
                {rail &&
                    tasks.enabled &&
                    createPortal(
                        <section className="vq-desktop-tasks" aria-label={tx("Subagents")}>
                            <strong>{tx("Subagents")}</strong>
                            <SpecialistProgress turn={lastTurn} live={specialists} />
                            <AgentError error={tasks.error} retry={tasks.retry} />
                            {!tasks.error && !tasks.loading && !tasks.items?.length && (
                                <p>{tx("No background tasks.")}</p>
                            )}
                            {!tasks.error &&
                                tasks.items?.map((task) => (
                                    <div key={task.id}>
                                        <UuidText>{task.runId}</UuidText>
                                        <span data-state={task.state}>{tx(taskStates[task.state])}</span>
                                        {navigate(task.runId)}
                                    </div>
                                ))}
                            {tasks.more && (
                                <Button tone="ghost" onClick={tasks.loadMore}>
                                    {tx("Load more")}
                                </Button>
                            )}
                        </section>,
                        rail,
                    )}
                {actionsHost ? (
                    createPortal(toolbar, actionsHost)
                ) : (
                    <div className="vq-agent-conversation-actions">{toolbar}</div>
                )}
                {presentation && !isConfirmation && contextLabel && contextId && (
                    <div className="vq-agent-context-card">
                        <div className="vq-agent-context-heading">
                            <span className="vq-agent-context-icon">
                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                                    <path
                                        d="M8 5h11v15H5V5h3m0 0V3h8v4H8V5m0 6h8m-8 4h8"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                            </span>
                            <div>
                                <strong>
                                    {editedContext === undefined && contextSummary
                                        ? contextSummary.title
                                        : tx(contextLabel)}
                                </strong>
                                {editedContext === undefined && contextSummary && (
                                    <small>{contextSummary.subtitle}</small>
                                )}
                            </div>
                            <Button
                                tone="ghost"
                                aria-controls={contextDetailsId}
                                aria-expanded={contextOpen}
                                onClick={() => setContextOpen((open) => !open)}
                            >
                                {tx(contextOpen ? "Hide context" : "View context")}
                            </Button>
                        </div>
                        <dl id={contextDetailsId} hidden={!contextOpen}>
                            {(editedContext === undefined && contextSummary
                                ? contextSummary.details
                                : [[tx(contextLabel), contextId]]
                            ).map(([name, value]) => (
                                <div key={name}>
                                    <dt>{name}</dt>
                                    <dd>{value}</dd>
                                </div>
                            ))}
                        </dl>
                    </div>
                )}
                <Viewport follow={followLatest}>
                    <section
                        className="vq-agent-message-scroll"
                        aria-label={tx("Conversation history")}
                        tabIndex={presentation ? 0 : undefined}
                        ref={messagesRef}
                        onPointerDown={() => {
                            historyGesture.current = true;
                        }}
                        onKeyDown={(event) => {
                            if (event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home") {
                                historyGesture.current = !history.loadEarlier(event.currentTarget);
                            }
                        }}
                        onScroll={(event) => {
                            if (historyGesture.current && history.loadEarlier(event.currentTarget))
                                historyGesture.current = false;
                        }}
                        onWheel={(event) => {
                            // An upward wheel gesture requests history even in a short
                            // screen, paging and automatic scrolling do not trigger this gesture request.
                            historyGesture.current = event.deltaY < 0 && !history.loadEarlier(event.currentTarget);
                        }}
                    >
                        {history.loadingEarlier && <Spinner label={tx("Loading VeriQ…")} size="compact" />}
                        {messages}
                    </section>
                </Viewport>
                {execute && (plan || canStageDraft || initialSourceAttachments !== undefined || canReviewProposal) && (
                    <Composer>
                        <form
                            className="vq-agent-composer"
                            onSubmit={(event) => {
                                event.preventDefault();
                                send();
                            }}
                        >
                            <div className="vq-agent-composer-fields">
                                {!presentation && !isConfirmation && contextLabel && contextId && (
                                    <p className="vq-agent-shortcut-context">
                                        {tx(contextLabel)} · <code>{contextId}</code>
                                    </p>
                                )}
                                {presentation && draftAttachments}
                                <Input
                                    ref={inputRef}
                                    className="vq-agent-composer-input"
                                    value={text}
                                    rows={presentation ? 3 : 4}
                                    maxLength={8_000}
                                    placeholder={tx("Type your message…")}
                                    aria-label={tx("Message")}
                                    onChange={(event) => setText(event.target.value)}
                                    disabled={!!operation}
                                />
                                {!presentation && draftAttachments}
                                {isConfirmation && !canSend && (
                                    <p>
                                        {tx(
                                            attachmentCount
                                                ? "Remove attachments before confirming."
                                                : "Review a matching proposal before confirming it.",
                                        )}
                                    </p>
                                )}
                                {!plan && canReviewProposal && <p>{tx("You can confirm a run proposal here.")}</p>}
                            </div>
                            <div className="vq-agent-composer-footer">
                                {(plan || canStageDraft) && (
                                    <AgentAttachmentPicker
                                        disabled={busy || !modelConfigured}
                                        reattach={reattach}
                                        onAdd={addFiles}
                                        labeled={!!presentation}
                                    />
                                )}
                                <div className="vq-agent-composer-actions">
                                    <Select
                                        aria-label={tx("Run follow-up")}
                                        appearance="default-dropdown"
                                        contentClassName="vq-agent-followup-menu"
                                        escapeClosesSelectOnly
                                        value={isConfirmation ? (latest?.delegationMode ?? "AUTO") : delegationMode}
                                        disabled={busy || isConfirmation || !modelConfigured}
                                        onValueChange={(mode) => {
                                            if (mode === "AUTO" || mode === "MAIN" || mode === "SUBAGENT")
                                                setDelegationMode(mode);
                                        }}
                                    >
                                        <SelectItem value="AUTO">{tx("Auto follow-up")}</SelectItem>
                                        <SelectItem value="SUBAGENT">{tx("Delegate follow-up")}</SelectItem>
                                        <SelectItem value="MAIN">{tx("Main conversation only")}</SelectItem>
                                    </Select>
                                    <button
                                        type="submit"
                                        className="vq-agent-send"
                                        disabled={busy || !canSend}
                                        aria-label={tx("Send")}
                                    >
                                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                                            <path
                                                d="M22 2L11 13M22 2l-7 20-4-9-9-4 20-7z"
                                                stroke="currentColor"
                                                strokeWidth="1.5"
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                            />
                                        </svg>
                                        {presentation && tx("Send")}
                                    </button>
                                </div>
                            </div>
                        </form>
                    </Composer>
                )}
                <ActionDialog
                    open={archiveOpen}
                    onOpenChange={setArchiveOpen}
                    title={tx("Archive conversation")}
                    description={tx("Archive conversation hint")}
                    action={
                        <Button
                            size="regular"
                            tone="danger"
                            disabled={busy}
                            onClick={() =>
                                void act("archive", async () => {
                                    await adapter.archive(id, signal);
                                    signal.throwIfAborted();
                                    setArchiveOpen(false);
                                    onArchived();
                                })
                            }
                        >
                            {tx("Archive conversation")}
                        </Button>
                    }
                />
            </article>
        </Frame>
    );
}
