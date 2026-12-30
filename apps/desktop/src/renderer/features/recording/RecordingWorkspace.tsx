import { requirePresent } from "@veriq/contracts/required";
import { Checkbox, UuidText } from "@veriq/ui";
import { stepPhases } from "../../../shared/recording-draft.js";
import { desktopEnumLabel } from "../../presentation/desktop-enums";
import { RecordingVersionScope } from "./RecordingVersionScope";
import { RecordingChoiceContext, useChoiceSource, useSourcePage, SourceControls } from "./source-choices";
import { ChoiceControls, useWorkingChoices } from "./working-choices";
import { localTables } from "../../ipc/local-query";
import { RecordingDraftPicker, DraftRecovery } from "./DraftRecovery";
import { VersionPicker, usePinnedVersion } from "./VersionPicker";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
    Button,
    RecordingField,
    ResourceSelect,
    ResourceSelectItem,
    TemporaryTableScope,
    PagedSearchCombobox,
    tx,
    useOperationFeedback,
    validateRecordingCase,
} from "@veriq/web/desktop";
import {
    useImperativeHandle,
    type Ref,
    useCallback,
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import type { LocatorV1, PlatformComponents } from "@veriq/contracts";
import type { AnnotationAction, RecordingEvent, RecordingMode, RecordingNotice } from "../../../shared/recording";
import { desktopErrorMessage } from "../../../shared/desktop-errors";
import { createRecordingServices, ExistingPublication } from "./services";
import { AnnotationDataPanel, type AnnotationActionEvent } from "./AnnotationDataPanel";
import { bindSelectColumn, optionDataset, tableDataset } from "./annotation-data";
import {
    applyRecordingEvent,
    buildCaseDraft,
    copyRecordingDraft,
    migrateRecordingDrafts,
    newRecordingDraft,
    recordingResourceKey,
    parseDraftObject,
    type DraftReference,
    type RecordingDraft,
} from "./draft-model";
import { LocatorEditor, validLocator } from "./LocatorEditor";
import { locatorLabel } from "../../../shared/recording";
import { PagedRecordingStepList } from "./RecordingStepList";
import { staticRowKeys, type PublishedVersion } from "./workspace-data";

type S = PlatformComponents["schemas"];
type DraftUpdate = (previous: RecordingDraft) => RecordingDraft;
type SelectedTarget = Extract<RecordingEvent, { type: "annotation-target" }>;
const workbenchTabs = {
    settings: ["用例", "Case"],
    tools: ["元素工具", "Element tools"],
    catalog: ["元素目录", "Catalog"],
    steps: ["步骤", "Steps"],
    data: ["数据", "Data"],
    run: ["执行", "Run"],
    resources: ["资源", "Resources"],
} as const;
type WorkbenchTab = keyof typeof workbenchTabs;

function draftNameError(name: string, duplicate: boolean, language: "zh" | "en") {
    if (!name) return "";
    if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,159}$/.test(name))
        return language === "zh"
            ? "请以英文字母或下划线开头，后续可用英文字母、数字、下划线、点和短横线"
            : "Start with a letter (A–Z, a–z) or underscore. You can also use digits, dots and hyphens after it.";
    if (duplicate)
        return language === "zh" ? "名称已使用，请换一个名称" : "This name is already in use. Choose another.";
    return "";
}
const toolLabels: Record<AnnotationAction, readonly [string, string]> = {
    catalog: ["加入元素目录", "Add to catalog"],
    click: ["添加点击步骤", "Add click"],
    fill: ["添加填写步骤", "Add fill"],
    captureOptions: ["采集下拉选项", "Capture options"],
    bindColumn: ["绑定数据列", "Bind data column"],
    extractData: ["采集表格或列表", "Capture table or list"],
};
const targetKinds: Record<SelectedTarget["kind"], readonly [string, string]> = {
    generic: ["页面元素", "Page element"],
    text: ["文本输入框", "Text input"],
    select: ["下拉选择框", "Dropdown"],
    table: ["表格", "Table"],
    list: ["列表", "List"],
};

const notices: Record<RecordingNotice, readonly [string, string]> = {
    NAVIGATION_BLOCKED: ["导航超出环境批准范围", "Navigation outside approved environment"],
    FRAME_BLOCKED: ["未录入子页面操作", "Frame action was not recorded"],
    POPUP_BLOCKED: ["新窗口已阻止", "New window blocked"],
    DOWNLOAD_BLOCKED: ["下载已阻止", "Download blocked"],
    LOAD_FAILED: ["页面加载失败", "Page load failed"],
    VIEW_CLOSED: ["录制浏览器已关闭", "Recording browser closed"],
    OPTIONS_UNAVAILABLE: [
        "请确认下拉框仍可用，选项最多 200 项，每项文字和值最多 256 字符。",
        "Check that the dropdown is available, with at most 200 options and 256 characters per label or value.",
    ],
    DATA_UNAVAILABLE: [
        "数据结构已变更或超出采集上限。请重新选择表格或列表。",
        "The data changed or exceeded the capture limit. Select the table or list again.",
    ],
};
const modeLabels: Record<RecordingMode, readonly [string, string]> = {
    record: ["录制", "Record"],
    annotate: ["标注", "Annotate"],
    paused: ["暂停", "Pause"],
};
const defaultBrowser = "chromium";
const refOf = ({ resourceId, revision }: S["DraftDTO"]): DraftReference => ({ resourceId, revision });

/**
 * Gives the workspace switcher a way to finish pending edits before discarding the editor.
 */
export interface RecordingExit {
    /**
     * Resolves true only after the last draft write and any active browser export finish.
     * A false result keeps the current workspace available for recovery or a second attempt.
     */
    finish(): Promise<boolean>;
}

interface Props {
    access: { role: string; permissions?: readonly string[]; archived: boolean };
    exit?: Ref<RecordingExit>;
    canPreviewFiles?: boolean;
    workspaceId: string;
    owner: string;
    language: "zh" | "en";
    openReport: (runId: string) => void;
    resourceTools?: ReactNode;
}

/**
 * Chooses the editable workbench, read-only recovery or an access notice from the latest
 * membership snapshot. Keep migrations and background writes inside the editable subtree.
 * The native command independently checks the selected workspace and the current grant.
 */
export function RecordingWorkspace(props: Props) {
    // Identity and workspace together define the lifetime of this local temporary table, and an employee switch must
    // create a new transport object and close contexts in the old scope.
    const scope = useMemo(
        () => ({ owner: props.owner, tables: localTables(props.workspaceId) }),
        [props.workspaceId, props.owner],
    );
    const { role, permissions, archived } = props.access;
    if (!(role === "EDITOR" || role === "ADMIN") || !permissions?.includes("view")) {
        return (
            <p role="status">
                {props.language === "zh"
                    ? "查看本机录制草稿需要工作区编辑者或管理员角色及查看权限"
                    : "Viewing local drafts requires an Editor or Admin role with view access"}
            </p>
        );
    }
    if (archived !== false || !permissions.includes("edit")) {
        return <DraftRecovery {...props} archived={archived} />;
    }
    return (
        <TemporaryTableScope workspaceId={props.workspaceId} transport={scope.tables}>
            <RecordingEditor {...props} />
        </TemporaryTableScope>
    );
}
function RecordingEditor({
    exit,
    canPreviewFiles = false,
    workspaceId,
    owner,
    language,
    openReport,
    resourceTools,
}: Props) {
    const controlId = useId();
    const bridge = window.veriq;
    const { showPending } = useOperationFeedback();
    const pendingWrite = useRef<ReturnType<typeof showPending>>();
    const services = useMemo(() => createRecordingServices(workspaceId), [workspaceId]);
    const [draft, setDraft] = useState(newRecordingDraft);
    const draftRef = useRef(draft);
    const [offer, setOffer] = useState<{
        draft: RecordingDraft;
        id: string;
        trigger: HTMLElement;
        resume: () => void;
    }>();
    const continueButton = useRef<HTMLButtonElement>(null);
    const currentTab = useRef<HTMLButtonElement>(null);
    const annotationTrigger = useRef<HTMLButtonElement>(null);
    const [draftSaved, setDraftSaved] = useState(false);
    // A draft write resolves to an empty string on success or a stable error code on failure. Keep the
    // latest promise available to exit actions before React publishes the saved indicator.
    const latestWrite = useRef<Promise<string>>();
    const [exportNotice, setExportNotice] = useState("");
    const queries = useQueryClient();
    const runtimeSelection = useQuery({
        queryKey: ["workspace", workspaceId, "recording-runtime", draft.runtimeId],
        enabled: !!draft.runtimeId,
        queryFn: ({ signal }) => services.runtime(requirePresent(draft.runtimeId), signal),
    });
    const recordingVersions = useMemo(
        () => ({
            versionOption: services.resources.versionOption,
            httpConnections: services.resources.httpConnections,
            versionOptions: (query: Parameters<typeof services.resources.versionOptions>[0], signal?: AbortSignal) =>
                services.resources.versionOptions({ ...query, excludeArchived: true }, signal),
        }),
        [services],
    );
    // An interrupted migration can have imported some drafts already. Invalidate the
    // directory on failure so the user can inspect those drafts before retrying.
    const migration = useQuery({
        queryKey: ["workspace", workspaceId, "recording-draft-migration", owner],
        staleTime: Infinity,
        queryFn: async ({ signal }) => {
            try {
                return await migrateRecordingDrafts(
                    localStorage,
                    owner,
                    (command) => bridge.recordingDraft({ workspaceId, owner, ...command }),
                    signal,
                );
            } catch (error) {
                if (!signal.aborted)
                    await queries.invalidateQueries({
                        queryKey: ["workspace", workspaceId, "recording-drafts", owner],
                    });
                throw error;
            }
        },
    });
    const [session, setSession] = useState("");
    const sessionRef = useRef("");
    const [exportFailed, setExportFailed] = useState(false);
    // Recovery is independent of the live recorder. Query by owner only when no active session needs
    // the close path, and leave publication to an explicit user action.
    const pendingExport = useQuery({
        queryKey: ["workspace", workspaceId, "pending-recording-export", owner],
        enabled: !session,
        retry: false,
        queryFn: () => bridge.recordingPending(owner),
    });
    const lifetime = useRef<AbortController>();
    const nativeView = useRef<HTMLElement>(null);
    const languageRef = useRef(language);
    languageRef.current = language;
    const [mode, setMode] = useState<RecordingMode>("paused");
    const [target, setTarget] = useState("");
    const [path, setPath] = useState("");
    const [busy, setBusy] = useState(false);
    const actionLock = useRef(false);
    const [status, setStatus] = useState("");
    const [browserNotice, setBrowserNotice] = useState<RecordingNotice | "">("");
    const [error, setError] = useState("");
    const [report, setReport] = useState<S["RunReportDTO"]>();
    const [reportError, setReportError] = useState("");
    const [validation, setValidation] = useState<S["JobDTO"]>();
    const [proposal, setProposal] = useState<LocatorV1>({ by: "veriqId", value: "" });
    const [proposalKey, setProposalKey] = useState("");
    const proposalInput = useRef<HTMLInputElement>(null);
    const [annotation, setAnnotation] = useState<AnnotationActionEvent>();
    const [annotationStatus, setAnnotationStatus] = useState("");
    const [revealStepId, setRevealStepId] = useState("");
    const [openedTabs, setOpenedTabs] = useState<WorkbenchTab[]>(["settings"]);
    const tab = openedTabs[0];
    const setTab = useCallback((next: WorkbenchTab, keepResourceEditor = false) => {
        setOpenedTabs((current) =>
            current[0] === next || (keepResourceEditor && current[0] === "resources")
                ? current
                : [next, ...current.filter((key) => key !== next)],
        );
    }, []);
    const [selected, setSelected] = useState<SelectedTarget>();
    const [locatorIndex, setLocatorIndex] = useState("");
    const selection = useRef<{ target: SelectedTarget; locatorIndex: string }>();
    const clearSelection = useCallback(() => {
        selection.current = undefined;
        setSelected(undefined);
        setLocatorIndex("");
        setAnnotation(undefined);
        setAnnotationStatus("");
        setProposal({ by: "veriqId", value: "" });
        setProposalKey("");
    }, []);

    const environment = usePinnedVersion(services.resources, workspaceId, draft.environmentVersionId).data;
    const roles = useMemo(
        () => (environment?.content.kind === "ENVIRONMENT" ? environment.content.document.roles : []),
        [environment],
    );
    const selectedCatalog = usePinnedVersion(services.resources, workspaceId, draft.catalogVersionId).data;
    const catalog = useMemo(
        () =>
            selectedCatalog?.content.kind === "ELEMENT_CATALOG"
                ? { versionId: selectedCatalog.id, document: selectedCatalog.content.document }
                : undefined,
        [selectedCatalog],
    );
    const selectedDataset = usePinnedVersion(services.resources, workspaceId, draft.datasetVersionId).data;
    const dataset = selectedDataset?.content.kind === "DATASET" ? selectedDataset.content.document : undefined;
    const rowKeys = useMemo(() => staticRowKeys(dataset), [dataset]);
    const rowChoices = useWorkingChoices(
        useMemo(() => rowKeys.map((id) => ({ id, label: id })), [rowKeys]),
        rowKeys.length > 0,
    );
    const roleChoices = useWorkingChoices(
        useMemo(() => roles.map(({ roleKey: id }) => ({ id, label: id })), [roles]),
        roles.length > 0,
    );
    const runtimeId = runtimeSelection.data?.status !== "REVOKED" ? runtimeSelection.data?.id : undefined;
    const supportedBrowser = (draft.browser ?? defaultBrowser) === defaultBrowser;
    const variables = useMemo(
        () => parseDraftObject(draft.planVariables) as S["ExecutionPlanWrite"]["variables"] | undefined,
        [draft.planVariables],
    );
    const variablesError = variables
        ? ""
        : language === "zh"
          ? "请输入 JSON 对象，或留空"
          : "Enter a JSON object or leave this field blank";
    const readyForRun =
        !!variables &&
        supportedBrowser &&
        !!environment &&
        !!runtimeId &&
        roles.some(({ roleKey }) => roleKey === draft.roleKey);
    const build = useMemo(() => buildCaseDraft(draft, catalog, validateRecordingCase), [draft, catalog]);
    const publicationCurrent =
        !!build.content &&
        draft.casePublication?.documentSnapshot === JSON.stringify(build.content.document) &&
        draft.suitePublication?.caseVersionId === draft.casePublication.id;
    const configuration = JSON.stringify([
        draft.environmentVersionId,
        draft.roleKey,
        draft.browser ?? defaultBrowser,
        draft.runtimeId ?? "",
    ]);

    const refreshDrafts = useCallback(() => {
        void queries
            .invalidateQueries({ queryKey: ["workspace", workspaceId, "recording-drafts", owner] })
            .catch(() => setError(languageRef.current === "zh" ? "草稿目录刷新失败" : "Draft list refresh failed"));
    }, [queries, workspaceId, owner]);

    const change = useCallback(
        (update: DraftUpdate) => {
            const next = update(draftRef.current);
            if (next === draftRef.current) return;
            setDraftSaved(false);
            draftRef.current = next;
            setDraft(next);
            // Associate completion with this immutable draft instance. A slow write for an earlier edit
            // must not mark a later unsaved change as durable or replace its error message.
            latestWrite.current = bridge.recordingDraft({ workspaceId, owner, action: "put", draft: next }).then(
                () => {
                    if (draftRef.current === next) {
                        setDraftSaved(true);
                        refreshDrafts();
                    }
                    return "";
                },
                (reason) => {
                    const code =
                        (reason instanceof Error ? reason.message : String(reason)) === "DRAFT_CONFLICT"
                            ? "DRAFT_CONFLICT"
                            : "DRAFT_SAVE_FAILED";
                    if (draftRef.current === next) setError(desktopErrorMessage(code, languageRef.current));
                    return code;
                },
            );
        },
        [owner, workspaceId, refreshDrafts],
    );

    const refreshVersions = useCallback(
        async (signal: AbortSignal) => {
            signal.throwIfAborted();
            await queries.invalidateQueries({ queryKey: ["workspace", workspaceId] });
        },
        [queries, workspaceId],
    );
    useEffect(() => {
        const controller = new AbortController();
        lifetime.current = controller;
        const { signal } = controller;
        const unsubscribe = bridge.recordingEvents((event) => {
            if (event.sessionId !== sessionRef.current || signal.aborted) return;
            if (event.type === "notice") {
                setBrowserNotice(event.code);
                if (event.code === "VIEW_CLOSED") {
                    sessionRef.current = "";
                    setSession("");
                    clearSelection();
                }
            } else if (event.type === "location") {
                clearSelection();
                setPath(event.url);
            } else if (event.type === "annotation-target") {
                clearSelection();
                selection.current = { target: event, locatorIndex: "" };
                setSelected(event);
                setBrowserNotice("");
                setTab("tools", true);
            } else if (event.type === "annotation-action") {
                const choice = selection.current;
                if (!choice || choice.target.id !== event.targetId || choice.target.navigation !== event.navigation)
                    return;
                const locatorChoice =
                    choice.locatorIndex === "" ? undefined : choice.target.candidates[Number(choice.locatorIndex)];
                const candidates = locatorChoice ? [locatorChoice] : event.candidates;
                setBrowserNotice("");
                setAnnotationStatus("");
                setAnnotation(undefined);
                if (event.action === "catalog") {
                    change((item) => applyRecordingEvent(item, { ...event, candidates, type: "annotation" }));
                    const locator = candidates.find(({ matches }) => matches === 1)?.locator;
                    setProposal(locator ?? { by: "veriqId", value: "" });
                    setProposalKey(
                        locator
                            ? locator.by === "role"
                                ? locator.role
                                : locator.by === "veriqId"
                                  ? locator.value
                                  : "element"
                            : "",
                    );
                    setTab("catalog");
                    requestAnimationFrame(() => proposalInput.current?.focus());
                } else if (event.action === "click" || event.action === "fill") {
                    if (draftRef.current.steps.length >= 500) {
                        setAnnotationStatus(
                            languageRef.current === "zh"
                                ? "操作步骤已达 500 项上限"
                                : "The case already has 500 action steps.",
                        );
                        return;
                    }
                    change((item) => applyRecordingEvent(item, { ...event, candidates }));
                    setRevealStepId(`step_${event.id}`);
                    setTab("steps");
                } else {
                    setAnnotation({ ...event, candidates });
                    setTab("tools");
                }
            } else {
                if (event.type === "navigation") clearSelection();
                change((previous) => applyRecordingEvent(previous, event));
            }
        });
        return () => {
            controller.abort();
            pendingWrite.current?.withdraw();
            unsubscribe();
            const id = sessionRef.current;
            sessionRef.current = "";
            if (id) void bridge.recordingClose(id).catch(() => undefined);
        };
    }, [change, clearSelection, setTab]);

    useEffect(() => {
        const element = nativeView.current;
        if (!element || !session) return;
        const sync = () => {
            const bounds = element.getBoundingClientRect();
            const overlaps = Array.from(document.querySelectorAll('[role="listbox"]')).some((list) => {
                const menu = list.getBoundingClientRect();
                return (
                    menu.width > 0 &&
                    menu.left < bounds.right &&
                    menu.right > bounds.left &&
                    menu.top < bounds.bottom &&
                    menu.bottom > bounds.top
                );
            });
            if (overlaps || document.querySelector('[role="dialog"][data-state="open"]')) {
                void bridge.recordingBounds(session, null).catch(() => undefined);
                return;
            }
            const x = Math.max(0, Math.ceil(bounds.left));
            const y = Math.max(0, Math.ceil(bounds.top));
            const width = Math.max(0, Math.floor(Math.min(innerWidth, bounds.right) - x));
            const height = Math.max(0, Math.floor(Math.min(innerHeight, bounds.bottom) - y));
            void bridge
                .recordingBounds(session, width && height ? { x, y, width, height } : null)
                .catch(() => undefined);
        };
        const observer = new ResizeObserver(sync);
        observer.observe(element);
        // Native browser views sit above the rendering layer and portal nodes, so monitor portal node additions and
        // removals and re-check the displayable region to avoid occluding operations.
        const portals = new MutationObserver(sync);
        portals.observe(document.body, { childList: true });
        const workspace = element.closest(".recording-workspace");
        if (workspace) observer.observe(workspace);
        const browser = element.closest(".recording-browser");
        if (browser) observer.observe(browser);
        window.addEventListener("resize", sync);
        window.addEventListener("scroll", sync, true);
        sync();
        return () => {
            observer.disconnect();
            portals.disconnect();
            window.removeEventListener("resize", sync);
            window.removeEventListener("scroll", sync, true);
        };
    }, [session]);

    const runId = draft.run?.runId;
    useEffect(() => {
        setReport(undefined);
        setReportError("");
        if (!runId) return;
        const controller = new AbortController();
        const { signal } = controller;
        void services.reports
            .subscribe(
                runId,
                (value) => {
                    if (!signal.aborted && value.run.id === runId) setReport(value);
                },
                signal,
            )
            .catch((failure) => {
                if (!signal.aborted) setReportError(desktopErrorMessage(failure, language));
            });
        return () => controller.abort();
    }, [language, runId, services]);

    const validationJobId = draft.run?.validationJobId;
    useEffect(() => {
        setValidation(undefined);
        if (!validationJobId) return;
        const controller = new AbortController();
        const { signal } = controller;
        let timer: number | undefined;
        const read = async () => {
            try {
                const job = await services.resources.job(validationJobId, signal);
                if (signal.aborted) return;
                setValidation(job);
                if (job.state === "FINISHED") return;
            } catch {
                if (signal.aborted) return;
            }
            timer = window.setTimeout(() => void read(), 750);
        };
        void read();
        return () => {
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [services, validationJobId]);

    /**
     * Explicit save and publish progress belongs to the current result dialog, while immediate operations of the
     * recording browser still use the original status area, and the background layout does not change with the
     * compilation process.
     */
    function publishStatus(message: string) {
        if (pendingWrite.current) pendingWrite.current.update(message);
        else setStatus(message);
    }

    async function action(
        work: (signal: AbortSignal, choice?: string) => Promise<void>,
        result?: string,
        choice?: string,
        trigger = document.activeElement instanceof HTMLElement ? document.activeElement : document.body,
    ) {
        const signal = lifetime.current?.signal;
        if (!signal || signal.aborted || actionLock.current) return;
        actionLock.current = true;
        setBusy(true);
        setError("");
        const pending = result
            ? showPending(language === "zh" ? "正在处理…" : "Working…", {
                  trigger,
                  onClose: () => {},
                  dismissible: false,
              })
            : undefined;
        pendingWrite.current = pending;
        try {
            await work(signal, choice);
            if (!signal.aborted && result)
                pending?.complete("success", result, undefined, () => {
                    if (choice && trigger.matches(":disabled")) currentTab.current?.focus();
                });
        } catch (failure) {
            if (!signal.aborted && failure instanceof ExistingPublication) {
                const id = failure.version.id;
                setOffer({
                    draft: draftRef.current,
                    id,
                    trigger,
                    resume: () => {
                        setOffer(undefined);
                        void action(
                            work,
                            language === "zh" ? "已选用已有版本" : "Existing version selected",
                            id,
                            trigger,
                        );
                    },
                });
                pending?.complete(
                    "success",
                    language === "zh"
                        ? "此草稿已有发布版本，请确认是否使用"
                        : "This draft already has a version. Choose whether to use it.",
                    undefined,
                    () => continueButton.current?.focus(),
                );
            } else if (!signal.aborted) {
                if (pending) pending.complete("failure", desktopErrorMessage(failure, language));
                else setError(desktopErrorMessage(failure, language));
            }
        } finally {
            actionLock.current = false;
            if (pendingWrite.current === pending) pendingWrite.current = undefined;
            if (!signal.aborted) setBusy(false);
        }
    }

    // An exit spans two durability boundaries. Preserve the latest editable draft first, then request
    // publication of the frozen browser script. A failed publication must leave the session available
    // for retry or a deliberate draft-only exit.
    async function closeBrowser(copy = false) {
        const signal = requirePresent(lifetime.current).signal;
        const id = sessionRef.current;
        // Prepare can emit the final browser events and enqueue a draft update. Read the current write
        // promise only after that drain has completed.
        if (id) await bridge.recordingPrepare(id);
        signal.throwIfAborted();
        let write: Promise<string> | undefined;
        let failure: string | undefined;
        // Freezing the producer drains its final events. An event handler may enqueue
        // a newer draft write while the previous one is settling, so follow the latest promise.
        do {
            write = latestWrite.current;
            failure = await write;
            signal.throwIfAborted();
        } while (write !== latestWrite.current);
        if (copy) {
            // Recovery after a revision conflict creates a distinct local draft. Adopt its
            // ID only if the write succeeded and the original stayed unchanged while waiting.
            const original = draftRef.current;
            const next = copyRecordingDraft(original);
            try {
                await bridge.recordingDraft({ workspaceId, owner, action: "put", draft: next });
            } catch {
                throw new Error("DRAFT_SAVE_FAILED");
            }
            signal.throwIfAborted();
            if (original !== draftRef.current) throw new Error("DRAFT_CONFLICT");
            draftRef.current = next;
            latestWrite.current = undefined;
            setDraft(next);
            setDraftSaved(true);
            setError("");
            refreshDrafts();
        } else if (failure) throw new Error(failure);
        if (!id) return;
        try {
            // A lost reply can mean the file already exists. Retry through the same session ID so the
            // host can check its receipt instead of publishing another file.
            await bridge.recordingClose(id);
        } catch {
            if (!signal.aborted) setExportFailed(true);
            throw new Error("RECORDING_EXPORT_FAILED");
        }
        signal.throwIfAborted();
        releaseBrowser();
        setExportNotice(language === "zh" ? "录制脚本已导出" : "Recording script exported");
    }

    // Clear browser selection and annotation state together after a confirmed export or an explicit
    // leave. A transient error during close must retain these values for recovery.
    function releaseBrowser() {
        sessionRef.current = "";
        setSession("");
        setExportFailed(false);
        setMode("paused");
        setPath("");
        setBrowserNotice("");
        clearSelection();
        setRevealStepId("");
    }

    // The surrounding shell can navigate only when the controlled finish actually reached its
    // completion point. The shared action wrapper may handle an error without rethrowing it to the
    // shell.
    useImperativeHandle(exit, () => ({
        async finish() {
            let done = false;
            await action(async () => {
                await closeBrowser();
                done = true;
            });
            return done;
        },
    }));

    async function openBrowser(signal: AbortSignal) {
        if (!environment) return;
        setBrowserNotice("");
        setExportNotice("");
        // Send both IDs from the resolved version. The host checks the current resource,
        // pinned version and approved origin independently before returning a session.
        const { sessionId } = await bridge.recordingOpen({
            workspaceId,
            resourceId: environment.resourceId,
            versionId: environment.id,
            ...(target ? { target } : {}),
        });
        if (signal.aborted) {
            // The native launch can complete after this editor has left the screen.
            // Close the returned session before it can leak into the next workspace.
            await bridge.recordingClose(sessionId);
            return;
        }
        sessionRef.current = sessionId;
        setMode("annotate");
        setSession(sessionId);
        setTab("tools");
    }

    async function saveCase(signal: AbortSignal) {
        if (!build.content) throw new Error("RECORDING_DRAFT_INCOMPLETE");
        const content = build.content;
        const current = draftRef.current;
        let existing = current.existing;
        publishStatus(language === "zh" ? "正在保存草稿" : "Saving draft");
        const remember = (saved: S["DraftDTO"]) => {
            change((previous) => {
                const { pendingCaseCreate: _initial, ...rest } = previous;
                return { ...rest, existing: refOf(saved) };
            });
        };
        if (!existing && current.pendingCaseCreate) {
            // A lost create reply leaves the first document on disk. Replay that exact
            // request to recover its resource and revision before submitting newer edits.
            const initial = current.pendingCaseCreate;
            const recovered = await services.saveDraft(
                {
                    clientDraftId: current.id,
                    key: initial.document.caseKey,
                    name: initial.name,
                    content: { kind: "CASE", document: initial.document },
                },
                signal,
            );
            signal.throwIfAborted();
            if (draftRef.current !== current) throw new Error("DRAFT_CONFLICT");
            remember(recovered);
            existing = refOf(recovered);
        }
        if (!existing) {
            // Persist the initial payload before the network call so a restart can
            // distinguish an unconfirmed creation from an ordinary draft update.
            change((previous) => ({
                ...previous,
                pendingCaseCreate: { name: current.title, document: content.document },
            }));
            const pending = draftRef.current;
            const failure = await latestWrite.current;
            signal.throwIfAborted();
            if (failure || pending !== draftRef.current) throw new Error(failure || "DRAFT_CONFLICT");
        }
        const saving = draftRef.current;
        const saved = await services.saveDraft(
            {
                clientDraftId: current.id,
                key: content.document.caseKey,
                name: current.title,
                content,
                ...(existing ? { existing } : {}),
            },
            signal,
        );
        signal.throwIfAborted();
        if (draftRef.current !== saving) throw new Error("DRAFT_CONFLICT");
        remember(saved);
        publishStatus(`${language === "zh" ? "草稿已保存" : "Draft saved"} · r${saved.revision}`);
        return saved;
    }

    async function saveCatalogDraft(signal: AbortSignal) {
        const current = draftRef.current;
        const [first, ...remaining] = [...(catalog?.document.elements ?? []), ...current.proposals];
        if (!first) return;
        const previous = current.catalogDraft;
        const baseVersionId = current.catalogVersionId;
        // A changed frozen base version of the element catalog requires a new draft; only the same base version may
        // reuse a save receipt, avoiding overwriting another version's recovery point.
        const recover = previous?.baseVersionId === baseVersionId ? previous : undefined;
        const clientDraftId = recover?.clientDraftId ?? current.catalogClientId ?? crypto.randomUUID();
        change((item) => ({ ...item, catalogClientId: clientDraftId }));
        const saving = draftRef.current;
        publishStatus(language === "zh" ? "正在保存元素目录草稿" : "Saving element catalog draft");
        const saved = await services.saveDraft(
            {
                clientDraftId,
                key: recordingResourceKey("CATALOG", clientDraftId),
                name: `${current.title || "Recorded"} catalog`,
                content: {
                    kind: "ELEMENT_CATALOG",
                    document: { schemaVersion: "1.0", elements: [first, ...remaining] },
                },
                ...(recover ? { existing: recover } : {}),
            },
            signal,
        );
        signal.throwIfAborted();
        if (draftRef.current !== saving) throw new Error("DRAFT_CONFLICT");
        change((item) => ({ ...item, catalogDraft: { ...refOf(saved), baseVersionId, clientDraftId } }));
        publishStatus(`${language === "zh" ? "元素目录草稿已保存" : "Catalog draft saved"} · r${saved.revision}`);
        return saved;
    }

    function saveOptions(name: string, clientDraftId: string, trigger: HTMLButtonElement) {
        if (!annotation || !name) return;
        const { id } = annotation;
        if (!annotation.preview?.count) return;
        void action(async (signal) => {
            const pending = showPending(language === "zh" ? "正在保存数据集草稿" : "Saving dataset draft", {
                trigger,
                onClose: () => {},
            });
            try {
                const { options, table } = await bridge.recordingCapture(annotation.sessionId, id);
                signal.throwIfAborted();
                const saved = await services.saveDraft(
                    {
                        clientDraftId,
                        key: recordingResourceKey("CAPTURE", clientDraftId),
                        name,
                        content: table ? tableDataset(table) : optionDataset(options ?? []),
                    },
                    signal,
                );
                signal.throwIfAborted();
                const savedLabel = language === "zh" ? "已保存数据集草稿" : "Dataset draft saved";
                const message = `${savedLabel} · ${name} · r${saved.revision}`;
                const source = annotationTrigger.current;
                setAnnotation((current) => (current?.id === id ? undefined : current));
                if (selection.current?.target.id === annotation.targetId) setAnnotationStatus(message);
                pending.complete("success", message, undefined, () => source?.focus());
            } catch (failure) {
                if (signal.aborted) pending.dismiss();
                else {
                    const message = desktopErrorMessage(failure, language);
                    pending.complete("failure", message);
                    if (selection.current?.target.id === annotation.targetId) setAnnotationStatus(message);
                }
            }
        });
    }

    function selectColumn(version: PublishedVersion, column: string) {
        if (annotation?.action !== "bindColumn") return;
        try {
            change((item) => bindSelectColumn(item, annotation, version, column));
            setRevealStepId(`step_${annotation.id}`);
            setTab("steps");
            setAnnotation(undefined);
            setAnnotationStatus("");
        } catch (failure) {
            const code = failure instanceof Error ? failure.message : "";
            setAnnotationStatus(
                code === "DATASET_VERSION_CONFLICT"
                    ? language === "zh"
                        ? "请选择用例当前的矩阵版本"
                        : "Choose the matrix version already used by this case."
                    : code === "STEP_LIMIT"
                      ? language === "zh"
                          ? "操作步骤已达 500 项上限"
                          : "The case already has 500 action steps."
                      : language === "zh"
                        ? "请选择已发布静态数据集的文本列"
                        : "Choose a text column from a published static dataset.",
            );
        }
    }

    // A local change during a remote read invalidates the proposed choice.
    async function publishSaved(saved: S["DraftDTO"], signal: AbortSignal, choice?: string) {
        const original = draftRef.current;
        const check = () => {
            signal.throwIfAborted();
            if (lifetime.current?.signal !== signal || draftRef.current !== original) throw new Error("DRAFT_CONFLICT");
        };
        const version = await services.publishDraft(saved, signal, check, choice);
        check();
        return version;
    }

    async function publishCatalog(signal: AbortSignal, choice?: string) {
        const saved = await saveCatalogDraft(signal);
        if (!saved) return;
        publishStatus(language === "zh" ? "正在发布元素目录" : "Publishing element catalog");
        const source = draftRef.current;
        const published = await publishSaved(saved, signal, choice);
        await refreshVersions(signal);
        signal.throwIfAborted();
        if (draftRef.current !== source) throw new Error("DRAFT_CONFLICT");
        change((item) => {
            const { catalogDraft: _published, catalogClientId: _id, ...rest } = item;
            return { ...rest, catalogVersionId: published.id, proposals: [] };
        });
        publishStatus(
            `${language === "zh" ? "元素目录已发布" : "Element catalog published"} · v${published.versionNo}`,
        );
    }

    async function startTrial(signal: AbortSignal) {
        if (!variables) throw new Error("RECORDING_VARIABLES_REQUIRE_JSON_OBJECT");
        if (!readyForRun || !runtimeId) throw new Error("RECORDING_EXECUTION_SELECTION_REQUIRED");
        const current = draftRef.current;
        const keys = rowKeys.filter((key) => current.dataRowKeys.includes(key));
        const rows = keys.length ? keys : rowKeys;
        if (
            keys.length !== current.dataRowKeys.length ||
            rows.length > 100 ||
            new Set(rows).size !== rows.length ||
            rows.some((key) => !key.trim() || [...key].length > 100) ||
            (current.datasetVersionId && !rows.length)
        )
            throw new Error("RECORDING_SELECTED_ROWS_CHANGED");
        const saved = await saveCase(signal);
        const selection = JSON.stringify([configuration, keys, variables]);
        const pending = current.pendingTrial;
        let jobId = pending?.revision === saved.revision && pending.selection === selection ? pending.jobId : "";
        let key = jobId ? (pending?.key ?? "") : "";
        publishStatus(language === "zh" ? "等待编译" : "Waiting for compilation");
        if (!jobId || !key) {
            const job = await services.validateDraft(saved.resourceId, saved.revision, signal);
            jobId = job.id;
            key = crypto.randomUUID();
            change((item) => ({ ...item, pendingTrial: { jobId, key, selection, revision: saved.revision } }));
        }
        const result = await services.startTrial(
            {
                draftValidationJobId: jobId,
                environmentVersionId: current.environmentVersionId,
                roleKeys: [current.roleKey],
                browsers: [defaultBrowser],
                runtimeIds: [runtimeId],
                variables,
                ...(keys.length ? { dataRowKeys: keys } : {}),
            },
            key,
            signal,
        );
        change((item) => {
            const { pendingTrial: _finished, ...rest } = item;
            return { ...rest, run: { runId: result.id, revision: saved.revision, validationJobId: jobId } };
        });
        publishStatus(language === "zh" ? "试跑已提交" : "Trial submitted");
    }

    async function publishSuite(signal: AbortSignal, choice?: string) {
        const saved = await saveCase(signal);
        signal.throwIfAborted();
        const previous = draftRef.current.casePublication;
        let caseVersionId = previous?.revision === saved.revision ? previous.id : "";
        const suiteChoice = caseVersionId ? choice : undefined;
        if (!caseVersionId) {
            publishStatus(language === "zh" ? "正在发布用例" : "Publishing case");
            const published = await publishSaved(saved, signal, choice);
            signal.throwIfAborted();
            caseVersionId = published.id;
            change((item) => ({
                ...item,
                casePublication: {
                    id: published.id,
                    revision: saved.revision,
                    documentSnapshot: JSON.stringify(build.content?.document),
                },
            }));
        }
        const oldSuite = draftRef.current.suitePublication;
        if (oldSuite?.caseVersionId === caseVersionId) {
            publishStatus(language === "zh" ? "套件版本已发布" : "Suite version already published");
            return;
        }
        const current = draftRef.current;
        const existing = current.suiteDraft;
        const clientDraftId = current.suiteClientId ?? crypto.randomUUID();
        change((item) => ({ ...item, suiteClientId: clientDraftId }));
        publishStatus(language === "zh" ? "正在发布套件" : "Publishing suite");
        const saving = draftRef.current;
        const savedSuite = await services.saveDraft(
            {
                clientDraftId,
                key: recordingResourceKey("SUITE", current.id),
                name: `${current.title} suite`,
                content: { kind: "SUITE", document: { schemaVersion: "1.0", cases: [{ versionId: caseVersionId }] } },
                ...(existing ? { existing } : {}),
            },
            signal,
        );
        signal.throwIfAborted();
        if (draftRef.current !== saving) throw new Error("DRAFT_CONFLICT");
        change((item) => ({ ...item, suiteDraft: { ...refOf(savedSuite), caseVersionId } }));
        const published = await publishSaved(savedSuite, signal, suiteChoice);
        signal.throwIfAborted();
        change((item) => ({ ...item, suitePublication: { id: published.id, caseVersionId } }));
        publishStatus(`${language === "zh" ? "套件已发布" : "Suite published"} · v${published.versionNo}`);
    }

    async function launchPlan(signal: AbortSignal) {
        const current = draftRef.current;
        const suite = current.suitePublication;
        if (!suite || !publicationCurrent || !readyForRun || !runtimeId || !variables) return;
        const overlapPolicy = current.overlapPolicy ?? "QUEUE";
        const maxCaseRetries = current.maxCaseRetries ?? 0;
        const selection = JSON.stringify([suite.id, configuration, overlapPolicy, maxCaseRetries, variables]);
        let plan = current.plan;
        if (plan?.selection !== selection) {
            publishStatus(language === "zh" ? "正在创建计划" : "Creating execution plan");
            const created = await services.createPlan(
                {
                    name: `${current.title} plan`,
                    suiteVersionId: suite.id,
                    environmentVersionId: current.environmentVersionId,
                    roleKeys: [current.roleKey],
                    browsers: [defaultBrowser],
                    runtimeIds: [runtimeId],
                    overlapPolicy,
                    maxCaseRetries,
                    variables,
                },
                signal,
            );
            if (created.suiteVersionId !== suite.id || created.environmentVersionId !== current.environmentVersionId)
                throw new Error("RECORDING_PLAN_SELECTION_MISMATCH");
            plan = { id: created.id, name: created.name, selection, launchKey: crypto.randomUUID() };
            const createdPlan = plan;
            change((item) => ({ ...item, plan: createdPlan }));
        }
        const result = await services.launchPlan(plan.id, {}, plan.launchKey, signal);
        const launched = { ...plan, launchKey: crypto.randomUUID(), lastRunId: result.runId };
        change((item) => ({ ...item, plan: launched }));
        publishStatus(`${language === "zh" ? "计划已启动" : "Plan launched"} · ${plan.name}`);
        await closeBrowser();
        openReport(result.runId);
    }

    const [bindAlias, setBindAlias] = useState("");
    const aliasInput = useRef<HTMLInputElement>(null);
    const [bindDataset, setBindDataset] = useState("");
    const workspaceSource = useMemo(
        () => ({
            type: "workspace" as const,
            ...(dataset ? { document: dataset } : {}),
            ...(draft.initialVariables ? { variables: draft.initialVariables } : {}),
            phases: {
                prepare: draft.prepare,
                steps: draft.steps,
                SUCCESS: draft.SUCCESS,
                FAILURE: draft.FAILURE,
                CANCELLED: draft.CANCELLED,
            },
            candidates: selected?.candidates ?? [],
        }),
        [
            dataset,
            draft.initialVariables,
            draft.prepare,
            draft.steps,
            draft.SUCCESS,
            draft.FAILURE,
            draft.CANCELLED,
            selected,
        ],
    );
    const choiceSource = useChoiceSource(workspaceId, workspaceSource);
    const locatorPage = useSourcePage({ field: "locators" }, choiceSource.reader, !!selected);
    const selectedLocator = locatorIndex ? selected?.candidates[Number(locatorIndex)] : undefined;
    const keyError = draftNameError(
        proposalKey,
        [...(catalog?.document.elements ?? []), ...draft.proposals].some(({ key }) => key === proposalKey),
        language,
    );
    const aliasError = draftNameError(bindAlias, Object.hasOwn(draft.datasetBindings, bindAlias), language);
    const versionControl = (
        kind: PublishedVersion["kind"],
        value: string,
        label: string,
        changeValue: (value: string) => void,
        testid?: string,
    ) => (
        <VersionPicker
            adapter={services.resources}
            workspaceId={workspaceId}
            kind={kind}
            required={kind === "ENVIRONMENT" || kind === "ELEMENT_CATALOG"}
            value={value}
            label={label}
            onChange={changeValue}
            testid={testid}
        />
    );
    const propose = (locator: LocatorV1) => {
        setProposal(locator);
        setProposalKey(locator.by === "role" ? locator.role : locator.by === "veriqId" ? locator.value : "element");
        setTab("catalog");
        requestAnimationFrame(() => proposalInput.current?.focus());
    };

    const checkpoints = useWorkingChoices(
        useMemo(
            () =>
                draft.steps.map(({ step, note, disabled }, index) => ({
                    id: step.id,
                    label: [index + 1, tx(`Case action ${step.action}`, { lng: language }), note]
                        .filter(Boolean)
                        .join(" · "),
                    disabled: !!disabled,
                })),
            [draft.steps, language],
        ),
        draft.kind === "WRITE",
    );
    const annotationRows = useWorkingChoices(
        useMemo(
            () =>
                draft.annotations.map((entry) => ({
                    id: entry.id,
                    label: entry.candidates.map((item) => locatorLabel(item.locator)).join(" "),
                })),
            [draft.annotations],
        ),
        draft.annotations.length > 0,
    );
    const proposalRows = useWorkingChoices(
        useMemo(
            () => draft.proposals.map((entry) => ({ id: entry.key, label: locatorLabel(entry.locator) })),
            [draft.proposals],
        ),
        draft.proposals.length > 0,
    );
    const bindingEntries = useMemo(() => Object.entries(draft.datasetBindings), [draft.datasetBindings]);
    const bindingRows = useWorkingChoices(
        useMemo(() => bindingEntries.map(([id, label]) => ({ id, label })), [bindingEntries]),
        bindingEntries.length > 0,
    );
    const messages = useMemo(
        () => [
            ...new Set(
                build.diagnostics.map(({ code, stepId, detail }) => [code, stepId, detail].filter(Boolean).join(" · ")),
            ),
        ],
        [build.diagnostics],
    );
    const diagnosticRows = useWorkingChoices(
        useMemo(() => messages.map((label, index) => ({ id: String(index), label })), [messages]),
        messages.length > 0,
    );
    const panels: Record<WorkbenchTab, ReactNode> = {
        settings: (
            <section className="panel recording-settings">
                <div className="header-actions">
                    <RecordingDraftPicker
                        controlId={controlId}
                        workspaceId={workspaceId}
                        owner={owner}
                        language={language}
                        draft={draftSaved ? draft : undefined}
                        revision={migration.data}
                        busy={busy}
                        onChange={(id) => {
                            if (!id) return;
                            void action(async () => {
                                await closeBrowser();
                                const restored = (await bridge.recordingDraft({
                                    workspaceId,
                                    owner,
                                    action: "get",
                                    id,
                                })) as RecordingDraft;
                                if (restored) {
                                    latestWrite.current = undefined;
                                    draftRef.current = restored;
                                    setDraft(restored);
                                    setDraftSaved(true);
                                    publishStatus(language === "zh" ? "已恢复本机草稿" : "Local draft restored");
                                }
                            });
                        }}
                    />
                    {!!migration.data?.unreadable && (
                        <p role="status">
                            {language === "zh" ? "未能恢复的旧草稿" : "Unreadable legacy drafts"} ·{" "}
                            {migration.data.unreadable}
                            {language === "zh" ? "。本机保留了原件" : ". Originals retained on this device."}
                        </p>
                    )}
                    {migration.error && (
                        <Button
                            tone="secondary"
                            type="button"
                            disabled={busy || migration.isFetching}
                            onClick={() => {
                                document.getElementById(controlId + "-draft")?.focus();
                                void migration.refetch();
                            }}
                        >
                            {language === "zh" ? "重试读取草稿" : "Retry local drafts"}
                        </Button>
                    )}
                    <Button
                        tone="secondary"
                        type="button"
                        disabled={busy}
                        onClick={() =>
                            void action(async () => {
                                await closeBrowser();
                                change(newRecordingDraft);
                                publishStatus("");
                            })
                        }
                    >
                        {language === "zh" ? "新建草稿" : "New draft"}
                    </Button>
                    <Button
                        tone="secondary"
                        type="button"
                        disabled={busy || (!draftSaved && !latestWrite.current && !session)}
                        onClick={() =>
                            void action(async () => {
                                await closeBrowser(true);
                                publishStatus(language === "zh" ? "已保留原草稿" : "Original draft retained");
                            })
                        }
                    >
                        {language === "zh" ? "复制为新草稿" : "Copy as new draft"}
                    </Button>
                    <Button tone="secondary" type="button" disabled={busy} onClick={() => void action(refreshVersions)}>
                        {language === "zh" ? "刷新已发布版本" : "Refresh published versions"}
                    </Button>
                </div>
                {draft.pendingCaseCreate?.document.caseKey.startsWith("case_") && (
                    <p role="status">
                        {language === "zh"
                            ? "旧版创建请求尚未确认。请重试原请求并核对云端，仅在确认未创建后复制为新草稿。"
                            : "A previous create request is unconfirmed. Retry it and check the cloud. " +
                              "Copy as a new draft only if the original was never created."}
                    </p>
                )}
                <fieldset disabled={busy}>
                    <legend>{language === "zh" ? "用例设置" : "Case settings"}</legend>
                    <label>
                        <span className="field-required" aria-hidden="true">
                            *
                        </span>
                        {language === "zh" ? "用例标题" : "Case title"}
                        <input
                            required
                            placeholder={language === "zh" ? "例如，员工姓名录入" : "Example: Employee name entry"}
                            data-testid="recording-title"
                            maxLength={160}
                            value={draft.title}
                            onChange={(event) => change((item) => ({ ...item, title: event.target.value }))}
                        />
                    </label>
                    <label>
                        <span className="field-required" aria-hidden="true">
                            *
                        </span>
                        {language === "zh" ? "用例类型" : "Case kind"}
                        <select
                            required
                            value={draft.kind}
                            onChange={(event) =>
                                change((item) => ({
                                    ...item,
                                    kind: event.target.value === "WRITE" ? "WRITE" : "READ",
                                }))
                            }
                        >
                            <option value="READ">{desktopEnumLabel("READ", language)}</option>
                            <option value="WRITE">{desktopEnumLabel("WRITE", language)}</option>
                        </select>
                    </label>
                    {versionControl(
                        "ENVIRONMENT",
                        draft.environmentVersionId,
                        language === "zh" ? "环境版本" : "Environment version",
                        (environmentVersionId) => {
                            void action(async () => {
                                await closeBrowser();
                                change((item) => ({ ...item, environmentVersionId, roleKey: "" }));
                            });
                        },
                        "recording-environment",
                    )}
                    <div>
                        <label>
                            <span className="field-required" aria-hidden="true">
                                *
                            </span>
                            {language === "zh" ? "业务角色" : "Business role"}
                            <select
                                required
                                data-testid="recording-role"
                                aria-describedby={controlId + "-role-help"}
                                value={draft.roleKey}
                                onChange={(event) => change((item) => ({ ...item, roleKey: event.target.value }))}
                            >
                                <option value="">{language === "zh" ? "选择角色" : "Choose role"}</option>
                                {draft.roleKey && !roleChoices.view.rows.some((row) => row.id === draft.roleKey) && (
                                    <option value={draft.roleKey}>{draft.roleKey}</option>
                                )}
                                {roleChoices.view.rows.map(({ id: roleKey }) => (
                                    <option key={roleKey} value={roleKey}>
                                        {roleKey}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <small id={controlId + "-role-help"}>
                            {language === "zh"
                                ? "试跑使用该角色已配置的凭据引用。"
                                : "Trials use the credential reference configured for this role."}
                        </small>
                    </div>
                    {roles.length > 0 && (
                        <ChoiceControls state={roleChoices} label={language === "zh" ? "业务角色" : "Business roles"} />
                    )}
                    {versionControl(
                        "ELEMENT_CATALOG",
                        draft.catalogVersionId,
                        language === "zh" ? "元素目录版本" : "Element catalog version",
                        (catalogVersionId) => {
                            change((item) => {
                                const { catalogClientId: _previousIdentity, ...rest } = item;
                                return { ...rest, catalogVersionId };
                            });
                        },
                        "recording-catalog",
                    )}
                    {versionControl(
                        "FIXTURE",
                        draft.fixtureVersionId ?? "",
                        language === "zh" ? "夹具版本" : "Fixture version",
                        (fixtureVersionId) => change((item) => ({ ...item, fixtureVersionId })),
                    )}
                    {draft.fixtureVersionId && (
                        <label>
                            {language === "zh" ? "夹具输入绑定（JSON）" : "Fixture input bindings (JSON)"}
                            <textarea
                                aria-describedby={controlId + "-fixture-help"}
                                placeholder="{}"
                                value={draft.fixtureInput ?? ""}
                                onChange={(event) => change((item) => ({ ...item, fixtureInput: event.target.value }))}
                            />
                        </label>
                    )}
                    {draft.fixtureVersionId && (
                        <small id={controlId + "-fixture-help"}>
                            {language === "zh"
                                ? "用 JSON 对象填写所选夹具的输入绑定。"
                                : "Enter the selected fixture’s input bindings as a JSON object."}
                        </small>
                    )}
                    <label>
                        {language === "zh" ? "初始变量类型（JSON）" : "Initial variable types (JSON)"}
                        <textarea
                            aria-describedby={controlId + "-variables-help"}
                            placeholder="{}"
                            value={draft.initialVariables ?? ""}
                            onChange={(event) => change((item) => ({ ...item, initialVariables: event.target.value }))}
                        />
                    </label>
                    <small id={controlId + "-variables-help"}>
                        {language === "zh" ? "用 JSON 声明变量类型，例如 " : "Declare variable types in JSON, such as "}
                        <code>{'{"name":"string"}'}</code>
                    </small>
                    {draft.kind === "WRITE" && (
                        <label htmlFor={controlId + "-checkpoint"}>
                            <span className="field-required" aria-hidden="true">
                                *
                            </span>
                            {language === "zh" ? "持久化检查点" : "Persistence checkpoint"}
                            <ResourceSelect
                                id={controlId + "-checkpoint"}
                                placeholder={language === "zh" ? "选择步骤" : "Choose action"}
                                required
                                value={draft.persistenceCheckpointStepId ?? ""}
                                onValueChange={(selectedValue) =>
                                    change((item) => ({ ...item, persistenceCheckpointStepId: selectedValue }))
                                }
                            >
                                <ResourceSelectItem value="">
                                    {language === "zh" ? "选择步骤" : "Choose action"}
                                </ResourceSelectItem>
                                {draft.persistenceCheckpointStepId &&
                                    !checkpoints.view.rows.some(
                                        (row) => row.id === draft.persistenceCheckpointStepId,
                                    ) && (
                                        <ResourceSelectItem value={draft.persistenceCheckpointStepId}>
                                            {draft.persistenceCheckpointStepId}
                                        </ResourceSelectItem>
                                    )}
                                {checkpoints.view.rows.map((row) => (
                                    <ResourceSelectItem key={row.id} value={row.id}>
                                        {row.label}
                                    </ResourceSelectItem>
                                ))}
                            </ResourceSelect>
                        </label>
                    )}
                    {draft.kind === "WRITE" && (
                        <ChoiceControls state={checkpoints} label={language === "zh" ? "持久化检查点" : "Checkpoint"} />
                    )}
                </fieldset>
            </section>
        ),
        tools: (
            <>
                <section className="panel recording-target" data-testid="recording-target-tools">
                    <h2>{language === "zh" ? "选中元素" : "Selected element"}</h2>
                    {selected ? (
                        <>
                            <p data-testid="recording-selected-element">
                                {targetKinds[selected.kind][language === "zh" ? 0 : 1]}
                                {selected.candidates[0] && ` · ${locatorLabel(selected.candidates[0].locator)}`}
                            </p>
                            <label htmlFor={controlId + "-locator"}>
                                {language === "zh" ? "元素定位方式" : "Element locator"}
                                <ResourceSelect
                                    id={controlId + "-locator"}
                                    placeholder={language === "zh" ? "自动匹配唯一定位" : "Match unique locator"}
                                    data-testid="recording-tool-locator"
                                    value={locatorIndex}
                                    disabled={busy}
                                    onValueChange={(selectedValue) => {
                                        const index = selectedValue;
                                        selection.current = { target: selected, locatorIndex: index };
                                        setLocatorIndex(index);
                                    }}
                                >
                                    <ResourceSelectItem value="">
                                        {language === "zh" ? "自动匹配唯一定位" : "Match unique locator"}
                                    </ResourceSelectItem>
                                    {selectedLocator &&
                                        !(locatorPage.data?.items ?? []).some((row) => row.id === locatorIndex) && (
                                            <ResourceSelectItem value={locatorIndex}>
                                                {locatorLabel(selectedLocator.locator)} · {selectedLocator.matches}
                                            </ResourceSelectItem>
                                        )}
                                    {(locatorPage.data?.items ?? []).map((row) => (
                                        <ResourceSelectItem key={row.id} value={row.id} disabled={!!row.disabled}>
                                            {row.label}
                                        </ResourceSelectItem>
                                    ))}
                                </ResourceSelect>
                            </label>
                            <SourceControls
                                page={locatorPage}
                                label={language === "zh" ? "定位候选" : "Locator choices"}
                            />
                            <div className="recording-context-actions">
                                {selected.actions.map((command) => (
                                    <Button
                                        tone="secondary"
                                        type="button"
                                        key={command}
                                        ref={command === annotation?.action ? annotationTrigger : undefined}
                                        disabled={busy}
                                        data-testid={`recording-tool-${command}`}
                                        onClick={() =>
                                            void action(async () => {
                                                setAnnotation(undefined);
                                                setAnnotationStatus("");
                                                try {
                                                    await bridge.recordingAnnotationAction(
                                                        session,
                                                        selected.id,
                                                        command,
                                                    );
                                                } catch (failure) {
                                                    if (selection.current?.target.id === selected.id) {
                                                        setAnnotationStatus(desktopErrorMessage(failure, language));
                                                    }
                                                }
                                            })
                                        }
                                    >
                                        {toolLabels[command][language === "zh" ? 0 : 1]}
                                    </Button>
                                ))}
                            </div>
                        </>
                    ) : (
                        <p role="status">
                            {language === "zh"
                                ? "在标注模式中点击右侧页面的元素。"
                                : "Click an element in the browser in Annotate mode."}
                        </p>
                    )}
                </section>
                {annotation && (
                    <AnnotationDataPanel
                        key={annotation.id}
                        event={annotation}
                        workspaceId={workspaceId}
                        adapter={services.resources}
                        matrixId={draft.datasetVersionId}
                        busy={busy}
                        saveOptions={saveOptions}
                        bindColumn={selectColumn}
                        cancel={() => {
                            annotationTrigger.current?.focus();
                            setAnnotation(undefined);
                            setAnnotationStatus("");
                        }}
                    />
                )}
                {annotationStatus && (
                    <p data-testid="recording-annotation-status" role="status">
                        {annotationStatus}
                    </p>
                )}
            </>
        ),
        catalog: (
            <section className="panel">
                <h2>{language === "zh" ? "元素目录草稿" : "Element catalog draft"}</h2>
                {annotationRows.view.rows.map(({ id }) => {
                    const candidates = draft.annotations.find((row) => row.id === id)?.candidates ?? [];
                    return (
                        <p key={id}>
                            {candidates.length
                                ? candidates.map(({ locator, matches }) => (
                                      <span key={locatorLabel(locator)}>
                                          {locatorLabel(locator)} ·{" "}
                                          {language === "zh"
                                              ? `匹配 ${matches} 项`
                                              : matches === 1
                                                ? "1 match"
                                                : `${matches} matches`}{" "}
                                          <Button
                                              tone="secondary"
                                              type="button"
                                              disabled={busy || matches !== 1}
                                              onClick={() => propose(locator)}
                                          >
                                              {language === "zh" ? "采用" : "Use locator"}
                                          </Button>{" "}
                                      </span>
                                  ))
                                : language === "zh"
                                  ? "无可用定位"
                                  : "No usable locator"}
                        </p>
                    );
                })}
                {draft.annotations.length > 0 && (
                    <ChoiceControls state={annotationRows} label={language === "zh" ? "已标注元素" : "Annotations"} />
                )}
                <fieldset disabled={busy}>
                    <legend>{language === "zh" ? "定位配置" : "Locator configuration"}</legend>
                    <RecordingField
                        label={language === "zh" ? "元素键" : "Element key"}
                        htmlFor={controlId + "-element-key"}
                        required
                        invalid={!!keyError}
                        hint={keyError}
                    >
                        <input
                            id={controlId + "-element-key"}
                            required
                            ref={proposalInput}
                            data-testid="recording-proposal-key"
                            value={proposalKey}
                            maxLength={160}
                            onChange={(event) => setProposalKey(event.target.value)}
                        />
                    </RecordingField>
                    <LocatorEditor locator={proposal} change={setProposal} />
                    <Button
                        tone="secondary"
                        type="button"
                        data-testid="recording-proposal-add"
                        disabled={!proposalKey || !!keyError || !validLocator(proposal)}
                        onClick={() => {
                            change((item) => ({
                                ...item,
                                proposals: [...item.proposals, { key: proposalKey, locator: proposal }],
                            }));
                            setProposalKey("");
                            setProposal({ by: "veriqId", value: "" });
                            proposalInput.current?.focus();
                        }}
                    >
                        {language === "zh" ? "添加定位" : "Add locator"}
                    </Button>
                    {proposalRows.view.rows.map(({ id: key, label }) => (
                        <p key={key}>
                            {key} · {label}{" "}
                            <Button
                                tone="danger"
                                type="button"
                                onClick={() => {
                                    change((item) => ({
                                        ...item,
                                        proposals: item.proposals.filter((existing) => existing.key !== key),
                                    }));
                                    proposalInput.current?.focus();
                                }}
                            >
                                {language === "zh" ? "移除" : "Remove"}
                            </Button>
                        </p>
                    ))}
                    {draft.proposals.length > 0 && (
                        <ChoiceControls
                            state={proposalRows}
                            label={language === "zh" ? "目录草稿" : "Catalog entries"}
                        />
                    )}
                    <Button
                        tone="secondary"
                        type="button"
                        data-testid="recording-catalog-save"
                        disabled={!draft.proposals.length}
                        onClick={() =>
                            void action(
                                async (signal) => {
                                    await saveCatalogDraft(signal);
                                },
                                language === "zh" ? "元素目录草稿已保存" : "Element catalog draft saved",
                            )
                        }
                    >
                        {language === "zh" ? "保存目录草稿" : "Save catalog draft"}
                    </Button>
                    <Button
                        tone="primary"
                        type="button"
                        data-testid="recording-catalog-publish"
                        disabled={!draft.proposals.length}
                        onClick={() =>
                            void action(
                                publishCatalog,
                                language === "zh" ? "元素目录已发布" : "Element catalog published",
                            )
                        }
                    >
                        {language === "zh" ? "发布新目录版本" : "Publish new catalog version"}
                    </Button>
                    <small>
                        {language === "zh"
                            ? "已发布版本固定。新版本发布后需要重新确认各步骤所用的元素。"
                            : "Confirm step targets after publishing a new catalog."}
                    </small>
                </fieldset>
            </section>
        ),
        data: (
            <section className="panel">
                <h2>{language === "zh" ? "数据" : "Data"}</h2>
                <fieldset disabled={busy}>
                    <legend>{language === "zh" ? "冻结数据" : "Frozen data"}</legend>
                    {versionControl(
                        "DATASET",
                        draft.datasetVersionId,
                        language === "zh" ? "静态矩阵版本" : "Static matrix version",
                        (datasetVersionId) => {
                            change((item) => ({ ...item, datasetVersionId, dataRowKeys: [] }));
                        },
                        "recording-dataset",
                    )}
                    {dataset?.schemaVersion === "2.0" && dataset.source.kind === "HTTP" && (
                        <p role="status">
                            {language === "zh"
                                ? "HTTP 数据集请作为命名数据集配置，不支持选择试跑行。"
                                : "Bind HTTP datasets by name. Trial rows are unavailable."}
                        </p>
                    )}
                    {rowKeys.length > 0 && (
                        <fieldset data-testid="recording-data-rows">
                            <legend>{language === "zh" ? "试跑行" : "Trial rows"}</legend>
                            <p>
                                {language === "zh"
                                    ? "未选中时使用全部已冻结行。"
                                    : "An empty selection uses all frozen rows."}
                            </p>
                            {rowChoices.view.rows.map(({ id: key }) => (
                                <label className="recording-inline" key={key}>
                                    <Checkbox
                                        checked={draft.dataRowKeys.includes(key)}
                                        onChange={(event) =>
                                            change((item) => ({
                                                ...item,
                                                dataRowKeys: event.target.checked
                                                    ? [...item.dataRowKeys, key]
                                                    : item.dataRowKeys.filter((existing) => existing !== key),
                                            }))
                                        }
                                    />{" "}
                                    {key}
                                </label>
                            ))}
                            <ChoiceControls state={rowChoices} label={language === "zh" ? "试跑行" : "Trial rows"} />
                        </fieldset>
                    )}
                    {bindingRows.view.rows.map(({ id: alias, label: id }) => (
                        <p key={alias}>
                            {alias} · <UuidText>{id}</UuidText>{" "}
                            <Button
                                tone="danger"
                                type="button"
                                onClick={() => {
                                    change((item) => ({
                                        ...item,
                                        datasetBindings: Object.fromEntries(
                                            Object.entries(item.datasetBindings).filter(([key]) => key !== alias),
                                        ),
                                    }));
                                    aliasInput.current?.focus();
                                }}
                            >
                                {language === "zh" ? "移除" : "Remove"}
                            </Button>
                        </p>
                    ))}
                    {bindingEntries.length > 0 && (
                        <ChoiceControls
                            state={bindingRows}
                            label={language === "zh" ? "命名数据集" : "Dataset bindings"}
                        />
                    )}
                    <RecordingField
                        label={language === "zh" ? "命名数据集别名" : "Dataset alias"}
                        htmlFor={controlId + "-dataset-alias"}
                        invalid={!!aliasError}
                        hint={aliasError}
                    >
                        <input
                            ref={aliasInput}
                            id={controlId + "-dataset-alias"}
                            value={bindAlias}
                            maxLength={160}
                            onChange={(event) => setBindAlias(event.target.value)}
                        />
                    </RecordingField>
                    {versionControl(
                        "DATASET",
                        bindDataset,
                        language === "zh" ? "命名数据集版本" : "Named dataset version",
                        setBindDataset,
                    )}
                    <Button
                        tone="secondary"
                        type="button"
                        disabled={!bindDataset || !bindAlias || !!aliasError}
                        onClick={() => {
                            change((item) => ({
                                ...item,
                                datasetBindings: { ...item.datasetBindings, [bindAlias]: bindDataset },
                            }));
                            setBindAlias("");
                            setBindDataset("");
                            aliasInput.current?.focus();
                        }}
                    >
                        {language === "zh" ? "添加命名数据集" : "Add named dataset"}
                    </Button>
                </fieldset>
            </section>
        ),
        steps: (
            <section className="panel">
                <h2>{language === "zh" ? "步骤" : "Steps"}</h2>
                <fieldset disabled={busy}>
                    <legend>{language === "zh" ? "执行顺序" : "Execution order"}</legend>
                    {stepPhases.map((phase) => (
                        <PagedRecordingStepList
                            key={`${draft.id}:${phase}`}
                            phase={phase}
                            steps={draft[phase]}
                            catalog={catalog}
                            versions={[]}
                            revealStepId={phase === "steps" ? revealStepId : ""}
                            propose={propose}
                            update={(items) => change((previous) => ({ ...previous, [phase]: items }))}
                        />
                    ))}
                </fieldset>
            </section>
        ),
        run: (
            <section className="panel">
                <h2>{language === "zh" ? "验证、试跑与发布" : "Validation, trial and publish"}</h2>
                <fieldset disabled={busy}>
                    <legend>{language === "zh" ? "执行配置" : "Execution settings"}</legend>
                    <label>
                        <span className="field-required" aria-hidden="true">
                            *
                        </span>
                        {language === "zh" ? "浏览器" : "Browser"}
                        <select
                            required
                            value={draft.browser ?? defaultBrowser}
                            onChange={(event) => {
                                const value = event.target.value;
                                if (value === defaultBrowser) change((item) => ({ ...item, browser: value }));
                            }}
                        >
                            <option value="chromium">Chromium</option>
                            {!supportedBrowser && (
                                <option disabled value={draft.browser}>
                                    {draft.browser}
                                </option>
                            )}
                        </select>
                    </label>
                    {!supportedBrowser && (
                        <p role="alert">
                            {language === "zh"
                                ? "请选择 Chromium 后再试跑或启动计划"
                                : "Choose Chromium to run a trial or plan"}
                        </p>
                    )}
                    <div className="vq-field" data-testid="recording-runtime">
                        <label htmlFor={controlId + "-runtime"}>
                            <span className="field-required" aria-hidden="true">
                                *
                            </span>
                            Runtime
                        </label>
                        <PagedSearchCombobox
                            id={controlId + "-runtime"}
                            placeholder={language === "zh" ? "选择 Runtime" : "Choose Runtime"}
                            toggleLabel="Runtime"
                            required
                            portal
                            queryKey={["workspace", workspaceId, "recording-runtimes"]}
                            read={services.runtimes}
                            rowId={(row) => row.id}
                            columnHeaders={[language === "zh" ? "名称" : "Name", language === "zh" ? "状态" : "Status"]}
                            rowColumns={(row) => [row.name, desktopEnumLabel(row.status, language)]}
                            rowTooltip={(row) => row.id + " · " + row.name}
                            fallbackLabel={runtimeSelection.data?.name ?? draft.runtimeId ?? ""}
                            {...(runtimeSelection.data
                                ? {
                                      fallbackTooltip: runtimeSelection.data.id + " · " + runtimeSelection.data.name,
                                      fallbackColumns: [
                                          runtimeSelection.data.name,
                                          desktopEnumLabel(runtimeSelection.data.status, language),
                                      ],
                                  }
                                : {})}
                            emptyLabel={language === "zh" ? "没有匹配的 Runtime" : "No matching runtimes"}
                            loadingLabel={language === "zh" ? "正在加载…" : "Loading…"}
                            emptyOption={{
                                label: language === "zh" ? "选择 Runtime" : "Choose Runtime",
                                when: "unfiltered",
                            }}
                            value={draft.runtimeId ?? ""}
                            onChange={(runtimeId) => change((item) => ({ ...item, runtimeId }))}
                        />
                    </div>
                    <label>
                        <span className="field-required" aria-hidden="true">
                            *
                        </span>
                        {language === "zh" ? "计划并发策略" : "Plan overlap policy"}
                        <select
                            required
                            value={draft.overlapPolicy ?? "QUEUE"}
                            onChange={(event) => {
                                const policy = event.target.value;
                                if (policy === "QUEUE" || policy === "SKIP" || policy === "REJECT")
                                    change((item) => ({ ...item, overlapPolicy: policy }));
                            }}
                        >
                            <option value="QUEUE">{desktopEnumLabel("QUEUE", language)}</option>
                            <option value="SKIP">{desktopEnumLabel("SKIP", language)}</option>
                            <option value="REJECT">{desktopEnumLabel("REJECT", language)}</option>
                        </select>
                    </label>
                    <label>
                        <span className="field-required" aria-hidden="true">
                            *
                        </span>
                        {language === "zh" ? "计划重试次数" : "Plan case retries"}
                        <input
                            required
                            type="number"
                            min={0}
                            max={1}
                            value={draft.maxCaseRetries ?? 0}
                            onChange={(event) => {
                                const value = event.target.valueAsNumber;
                                if (Number.isInteger(value) && value >= 0 && value <= 1)
                                    change((item) => ({ ...item, maxCaseRetries: value }));
                            }}
                        />
                    </label>
                    <RecordingField
                        label={
                            language === "zh"
                                ? "试跑与计划的初始变量值（JSON）"
                                : "Trial and plan initial variable values (JSON)"
                        }
                        htmlFor={controlId + "-plan-variables"}
                        invalid={!!variablesError}
                        hint={variablesError}
                    >
                        <textarea
                            id={controlId + "-plan-variables"}
                            placeholder="{}"
                            value={draft.planVariables ?? ""}
                            onChange={(event) => change((item) => ({ ...item, planVariables: event.target.value }))}
                        />
                    </RecordingField>
                    <div className="header-actions">
                        <Button
                            tone="secondary"
                            type="button"
                            data-testid="recording-save"
                            disabled={!build.content}
                            onClick={() =>
                                void action(
                                    async (signal) => {
                                        await saveCase(signal);
                                    },
                                    language === "zh" ? "云端草稿已保存" : "Cloud draft saved",
                                )
                            }
                        >
                            {language === "zh" ? "保存云端草稿" : "Save cloud draft"}
                        </Button>
                        <Button
                            tone="secondary"
                            type="button"
                            data-testid="recording-trial"
                            disabled={!build.content || !readyForRun}
                            onClick={() => void action(startTrial)}
                        >
                            {language === "zh" ? "试跑" : "Run trial"}
                        </Button>
                        <Button
                            tone="secondary"
                            type="button"
                            data-testid="recording-publish"
                            disabled={!build.content}
                            onClick={() =>
                                void action(
                                    publishSuite,
                                    language === "zh" ? "用例及套件已发布" : "Case and suite published",
                                )
                            }
                        >
                            {language === "zh" ? "发布用例及套件" : "Publish case and suite"}
                        </Button>
                        <Button
                            tone="primary"
                            type="button"
                            data-testid="recording-launch"
                            disabled={!readyForRun || !publicationCurrent}
                            onClick={() => void action(launchPlan)}
                        >
                            {draft.plan?.lastRunId
                                ? language === "zh"
                                    ? "再次启动计划"
                                    : "Launch plan again"
                                : language === "zh"
                                  ? "创建并启动计划"
                                  : "Create and launch plan"}
                        </Button>
                    </div>
                </fieldset>
                {build.diagnostics.length > 0 && (
                    <ul className="recording-diagnostics">
                        {diagnosticRows.view.rows.map((row) => (
                            <li key={row.id}>
                                <UuidText>{row.label}</UuidText>
                            </li>
                        ))}
                    </ul>
                )}
                {messages.length > 0 && (
                    <ChoiceControls state={diagnosticRows} label={language === "zh" ? "诊断" : "Diagnostics"} />
                )}
                {draft.casePublication && (
                    <p>
                        {language === "zh" ? "已发布用例版本" : "Published case version"} · {draft.casePublication.id}
                    </p>
                )}
                {draft.suitePublication && (
                    <p data-testid="recording-suite-version">
                        {language === "zh" ? "已发布套件版本" : "Published suite version"} · {draft.suitePublication.id}
                    </p>
                )}
                {draft.suitePublication && !publicationCurrent && (
                    <p role="status">
                        {language === "zh" ? "当前编辑需要重新发布" : "Publish current edits before launching"}
                    </p>
                )}
                {draft.run && (
                    <div className="recording-trial">
                        <p role="status">
                            {language === "zh" ? "试跑" : "Trial"} · r{draft.run.revision}
                            {" · "}
                            {report?.run.state === "FINISHED"
                                ? report.run.outcome
                                    ? tx(`Run outcome: ${report.run.outcome}`)
                                    : tx("Run state: FINISHED")
                                : report?.run.state === "RUNNING"
                                  ? language === "zh"
                                      ? "执行中"
                                      : "Running"
                                  : report?.run.state === "CANCEL_REQUESTED"
                                    ? language === "zh"
                                        ? "取消中"
                                        : "Cancelling"
                                    : validationJobId && validation?.state !== "FINISHED"
                                      ? language === "zh"
                                          ? "等待编译"
                                          : "Waiting for compilation"
                                      : language === "zh"
                                        ? "等待 Runtime"
                                        : "Waiting for Runtime"}
                        </p>
                        {report && (
                            <p>
                                {language === "zh" ? "首次通过" : "Passed on first attempt"} ·{" "}
                                {report.statistics.firstPassCount}/{report.statistics.caseCount}
                            </p>
                        )}
                        {reportError && <p role="alert">{reportError}</p>}
                        <Button
                            tone="secondary"
                            type="button"
                            data-testid="recording-open-report"
                            onClick={() =>
                                void action(async () => {
                                    await closeBrowser();
                                    openReport(draft.run?.runId ?? "");
                                })
                            }
                        >
                            {language === "zh" ? "打开试跑报告" : "Open trial report"}
                        </Button>
                        {report?.run.state !== "FINISHED" && (
                            <Button
                                tone="danger"
                                type="button"
                                disabled={busy || report?.run.state === "CANCEL_REQUESTED"}
                                onClick={() =>
                                    void action(async (signal) => {
                                        if (runId) await services.cancelTrial(runId, signal);
                                    })
                                }
                            >
                                {language === "zh" ? "取消试跑" : "Cancel trial"}
                            </Button>
                        )}
                    </div>
                )}
            </section>
        ),
        resources: resourceTools,
    };

    return (
        <RecordingChoiceContext.Provider value={choiceSource.reader}>
            {choiceSource.error && (
                <Button
                    tone="secondary"
                    type="button"
                    onClick={() => {
                        currentTab.current?.focus();
                        choiceSource.retry();
                    }}
                >
                    {language === "zh" ? "重试候选查询" : "Retry choices"}
                </Button>
            )}
            <RecordingVersionScope
                canPreviewFiles={canPreviewFiles}
                owner={owner}
                workspaceId={workspaceId}
                adapter={recordingVersions}
            >
                <section
                    className="recording-workspace"
                    data-resources={tab === "resources" || undefined}
                    data-testid="recording-workspace"
                >
                    <aside
                        className="recording-toolbox"
                        data-testid="recording-toolbox"
                        aria-label={language === "zh" ? "测试设计工具" : "Test design tools"}
                    >
                        <nav className="recording-tabs" aria-label={language === "zh" ? "设计面板" : "Design panels"}>
                            {(Object.keys(workbenchTabs) as WorkbenchTab[])
                                .filter((key) => key !== "resources" || resourceTools)
                                .map((key) => (
                                    <button
                                        type="button"
                                        key={key}
                                        ref={tab === key ? currentTab : undefined}
                                        aria-current={tab === key ? "page" : undefined}
                                        data-testid={`recording-tab-${key}`}
                                        onClick={() => setTab(key)}
                                    >
                                        {workbenchTabs[key][language === "zh" ? 0 : 1]}
                                    </button>
                                ))}
                        </nav>
                        {(Object.keys(workbenchTabs) as WorkbenchTab[])
                            .filter((key) => openedTabs.includes(key))
                            .map((key) => (
                                <div
                                    className="recording-tool-content"
                                    hidden={key !== tab}
                                    key={key}
                                    data-testid={`recording-panel-${key}`}
                                >
                                    {panels[key]}
                                </div>
                            ))}
                        {offer?.draft === draft && (
                            <div className="header-actions">
                                <UuidText>{offer.id}</UuidText>
                                <Button
                                    ref={continueButton}
                                    tone="primary"
                                    type="button"
                                    disabled={busy}
                                    onClick={offer.resume}
                                >
                                    {language === "zh" ? "使用已有版本并继续" : "Use existing version and continue"}
                                </Button>
                                <Button
                                    tone="secondary"
                                    type="button"
                                    disabled={busy}
                                    onClick={() => {
                                        offer.trigger.focus();
                                        setOffer(undefined);
                                    }}
                                >
                                    {language === "zh" ? "取消" : "Cancel"}
                                </Button>
                            </div>
                        )}
                        {!session && pendingExport.data?.id && (
                            <Button
                                type="button"
                                tone="secondary"
                                disabled={busy}
                                onClick={() => void action(async (signal) => {
                                    // The host rechecks current edit permission and verifies the
                                    // persisted digest. Only refresh the pending list after a confirmed
                                    // publication in this still-active view.
                                    await bridge.recordingResume(owner, requirePresent(pendingExport.data?.id));
                                    signal.throwIfAborted();
                                    setExportNotice(language === "zh" ? "录制脚本已导出" : "Recording script exported");
                                    await pendingExport.refetch();
                                })}
                            >
                                {language === "zh" ? "恢复待导出的脚本" : "Recover pending export"}
                            </Button>
                        )}
                        {exportNotice && <p role="status">{exportNotice}</p>}
                        {(status || error) && (
                            <div className="recording-feedback">
                                {status && (
                                    <p data-testid="recording-status" role="status">
                                        {status}
                                    </p>
                                )}
                                {error && (
                                    <p data-testid="recording-error" role="alert">
                                        {error}
                                    </p>
                                )}
                            </div>
                        )}
                    </aside>
                    <section className="panel recording-browser" hidden={tab === "resources"}>
                        <h2>{language === "zh" ? "录制浏览器" : "Recording browser"}</h2>
                        <div className="header-actions">
                            <label>
                                {language === "zh" ? "目标路径" : "Target path"}
                                <input
                                    value={target}
                                    placeholder="/"
                                    maxLength={2048}
                                    disabled={busy}
                                    onChange={(event) => setTarget(event.target.value)}
                                />
                            </label>
                            {session ? (
                                <>
                                    <Button
                                        tone="secondary"
                                        type="button"
                                        disabled={busy || exportFailed || !target}
                                        onClick={() =>
                                            void action(async () => {
                                                await bridge.recordingNavigate(session, target);
                                            })
                                        }
                                    >
                                        {language === "zh" ? "前往" : "Go"}
                                    </Button>
                                    <Button
                                        tone="secondary"
                                        type="button"
                                        data-testid="recording-browser-close"
                                        disabled={busy}
                                        onClick={() => void action(() => closeBrowser())}
                                    >
                                        {exportFailed
                                            ? language === "zh" ? "重试导出" : "Retry export"
                                            : language === "zh" ? "关闭浏览器" : "Close browser"}
                                    </Button>
                                    {exportFailed && (
                                        <Button
                                            type="button"
                                            tone="secondary"
                                            disabled={busy}
                                            onClick={() => void action(async (signal) => {
                                                const failure = await latestWrite.current;
                                                if (failure) throw new Error(failure);
                                                // This action intentionally keeps the saved editor
                                                // draft without asserting that script publication
                                                // succeeded. A pending native intent can still be
                                                // recovered independently.
                                                await bridge.recordingLeave(session);
                                                signal.throwIfAborted();
                                                releaseBrowser();
                                            })}
                                        >
                                            {language === "zh" ? "保留草稿并退出" : "Keep draft and exit"}
                                        </Button>
                                    )}
                                </>
                            ) : (
                                <Button
                                    tone="secondary"
                                    type="button"
                                    data-testid="recording-browser-open"
                                    disabled={busy || !environment}
                                    onClick={() => void action(openBrowser)}
                                >
                                    {language === "zh" ? "打开录制浏览器" : "Open recording browser"}
                                </Button>
                            )}
                        </div>
                        {session && (
                            <>
                                <fieldset className="recording-mode">
                                    <legend>{language === "zh" ? "录制模式" : "Recording mode"}</legend>
                                    {(Object.keys(modeLabels) as RecordingMode[]).map((value) => (
                                        <Button
                                            tone="secondary"
                                            key={value}
                                            type="button"
                                            data-testid={`recording-mode-${value}`}
                                            aria-pressed={mode === value}
                                            disabled={busy}
                                            onClick={() =>
                                                void action(async () => {
                                                    const current = await bridge.recordingMode(session, value);
                                                    clearSelection();
                                                    setMode(value);
                                                    const initialPath = current.path;
                                                    if (value === "record" && initialPath) {
                                                        change((item) =>
                                                            item.steps.length
                                                                ? item
                                                                : applyRecordingEvent(item, {
                                                                      sessionId: session,
                                                                      id: crypto.randomUUID(),
                                                                      type: "navigation",
                                                                      cause: "initial",
                                                                      navigation: 0,
                                                                      path: initialPath,
                                                                  }),
                                                        );
                                                    }
                                                })
                                            }
                                        >
                                            {modeLabels[value][language === "zh" ? 0 : 1]}
                                        </Button>
                                    ))}
                                </fieldset>
                                {path && <p data-testid="recording-current-path">{path}</p>}
                                <section
                                    className="recording-viewport"
                                    data-testid="recording-viewport"
                                    aria-label={language === "zh" ? "被测页面" : "Target page"}
                                    ref={nativeView}
                                />
                            </>
                        )}
                        {browserNotice && <p role="status">{notices[browserNotice][language === "zh" ? 0 : 1]}</p>}
                    </section>
                </section>
            </RecordingVersionScope>
        </RecordingChoiceContext.Provider>
    );
}
