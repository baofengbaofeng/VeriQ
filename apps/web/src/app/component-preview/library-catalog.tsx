import { lazy, Suspense, type ComponentType } from "react";
import type { ElementStates } from "../../../vendor/catalog/demo/elements/states/types";
import type { PreviewGroup } from "./preview-catalog";
import { useSampleState } from "./preview-state";
import { Spinner } from "../../components/Spinner";
import { tx } from "../../i18n/locale";

const LibrarySample = lazy(() => import("./LibrarySample"));
const TailAdminExample = lazy(() => import("./TailAdminExamples"));

function isolated(Sample: ComponentType) {
    return function LibraryDemo({ active }: { active: boolean }) {
        if (!active) return null;
        return (
            <Suspense fallback={<Spinner label={tx("Loading page")} />}>
                <LibrarySample>
                    <Sample />
                </LibrarySample>
            </Suspense>
        );
    };
}

function tailDemo(kind: string) {
    return isolated(() => <TailAdminExample kind={kind} />);
}

/**
 * Each upstream state is a fixture. Default always runs the live demo.
 */
function agentElement(
    load: () => Promise<{ default: ComponentType }>,
    fixtures?: () => Promise<{ states: ElementStates }>,
) {
    const Live = lazy(load);
    const Fixed =
        fixtures &&
        lazy(async () => {
            const { states } = await fixtures();
            return {
                default: ({ index }: { index: number }) => {
                    const State = states[index]?.Component;
                    return State ? <State /> : <Live />;
                },
            };
        });
    return isolated(() => <ElementDemo Live={Live} Fixed={Fixed} />);
}
function ElementDemo({ Live, Fixed }: { Live: ComponentType; Fixed: ComponentType<{ index: number }> | undefined }) {
    const { state } = useSampleState();
    return Fixed && state.startsWith("sample-") ? <Fixed key={state} index={Number(state.slice(7))} /> : <Live />;
}

export const libraryGroups: readonly PreviewGroup[] = [
    {
        id: "library-tailadmin",
        label: "library-tailadmin",
        icon: "design",
        categories: [
            {
                id: "library-tailadmin-1",
                icon: "design",
                label: "library-tailadmin-1",
                examples: [
                    {
                        id: "VQ-C072",
                        label: "VQ-C072",
                        library: true,
                        states: ["disabled"],
                        Demo: tailDemo("accordion"),
                    },
                    {
                        id: "VQ-C073",
                        label: "VQ-C073",
                        library: true,
                        states: ["disabled"],
                        Demo: tailDemo("collapsible"),
                    },
                    {
                        id: "VQ-C074",
                        label: "VQ-C074",
                        library: true,
                        states: ["loading", "empty", "error"],
                        Demo: tailDemo("card"),
                    },
                    { id: "VQ-C075", label: "VQ-C075", library: true, Demo: tailDemo("separator") },
                    { id: "VQ-C076", label: "VQ-C076", library: true, Demo: tailDemo("scroll-area") },
                    { id: "VQ-C077", label: "VQ-C077", library: true, Demo: tailDemo("resizable") },
                ],
            },
            {
                id: "library-tailadmin-2",
                icon: "table",
                label: "library-tailadmin-2",
                examples: [
                    {
                        id: "VQ-C078",
                        label: "VQ-C078",
                        library: true,
                        states: ["disabled"],
                        Demo: tailDemo("input-group"),
                    },
                    {
                        id: "VQ-C079",
                        label: "VQ-C079",
                        library: true,
                        states: ["invalid", "disabled"],
                        Demo: tailDemo("input-otp"),
                    },
                    { id: "VQ-C080", label: "VQ-C080", library: true, states: ["disabled"], Demo: tailDemo("slider") },
                    { id: "VQ-C081", label: "VQ-C081", library: true, states: ["disabled"], Demo: tailDemo("toggle") },
                    {
                        id: "VQ-C082",
                        label: "VQ-C082",
                        library: true,
                        states: ["disabled"],
                        Demo: tailDemo("toggle-group"),
                    },
                    {
                        id: "VQ-C083",
                        label: "VQ-C083",
                        library: true,
                        states: ["disabled"],
                        Demo: tailDemo("button-group"),
                    },
                    { id: "VQ-C084", label: "VQ-C084", library: true, states: ["disabled"], Demo: tailDemo("popover") },
                ],
            },
            {
                id: "library-tailadmin-3",
                icon: "code",
                label: "library-tailadmin-3",
                examples: [
                    { id: "VQ-C085", label: "VQ-C085", library: true, Demo: tailDemo("default") },
                    { id: "VQ-C086", label: "VQ-C086", library: true, Demo: tailDemo("info") },
                    { id: "VQ-C087", label: "VQ-C087", library: true, Demo: tailDemo("success") },
                    { id: "VQ-C088", label: "VQ-C088", library: true, Demo: tailDemo("warning") },
                    { id: "VQ-C089", label: "VQ-C089", library: true, Demo: tailDemo("destructive") },
                    { id: "VQ-C090", label: "VQ-C090", library: true, Demo: tailDemo("progress-bar") },
                    { id: "VQ-C091", label: "VQ-C091", library: true, Demo: tailDemo("skeleton") },
                    { id: "VQ-C092", label: "VQ-C092", library: true, Demo: tailDemo("video") },
                ],
            },
        ],
    },
    {
        id: "library-chat",
        label: "library-chat",
        icon: "nav-history",
        categories: [
            {
                id: "library-chat-1",
                icon: "nav-history",
                label: "library-chat-1",
                examples: [
                    {
                        id: "VQ-C093",
                        label: "VQ-C093",
                        library: true,
                        fixtures: [
                            ["加载中", "Loading"],
                            ["没有数据", "Empty"],
                            ["未命名", "Untitled"],
                            ["长列表", "Long list"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/thread-list").then((module) => ({
                                    default: module.ThreadListDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/thread-list"),
                        ),
                    },
                    {
                        id: "VQ-C094",
                        label: "VQ-C094",
                        library: true,
                        fixtures: [
                            ["已筛选", "Filtered"],
                            ["无匹配", "No matches"],
                            ["没有会话", "No threads"],
                            ["只读", "Read only"],
                            ["多个长标题", "Long titles"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/thread-search").then((module) => ({
                                    default: module.ThreadSearchDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/thread-search"),
                        ),
                    },
                    {
                        id: "VQ-C095",
                        label: "VQ-C095",
                        library: true,
                        fixtures: [
                            ["空查询", "Empty query"],
                            ["无匹配", "No matches"],
                            ["最后一项", "Last match"],
                            ["无步进", "No stepper"],
                            ["多条命中", "Many hits"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/conversation-search").then((module) => ({
                                    default: module.ConversationSearchDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/conversation-search"),
                        ),
                    },
                    {
                        id: "VQ-C096",
                        label: "VQ-C096",
                        library: true,
                        fixtures: [
                            ["单轮", "Single turn"],
                            ["进行中", "In progress"],
                            ["长对话", "Long thread"],
                            ["非文字轮次", "Non-text turns"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/conversation-map").then((module) => ({
                                    default: module.ConversationMapDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/conversation-map"),
                        ),
                    },
                    {
                        id: "VQ-C097",
                        label: "VQ-C097",
                        library: true,
                        fixtures: [
                            ["无轮次", "No turns"],
                            ["仅提问", "Question only"],
                            ["长对话", "Long thread"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/shared-conversation").then((module) => ({
                                    default: module.SharedConversationDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/shared-conversation"),
                        ),
                    },
                    {
                        id: "VQ-C098",
                        label: "VQ-C098",
                        library: true,
                        fixtures: [
                            ["已是最新", "At latest"],
                            ["已恢复", "Restored"],
                            ["单个检查点", "One checkpoint"],
                            ["只读", "Read only"],
                            ["多个长标签", "Long labels"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/checkpoint-history").then((module) => ({
                                    default: module.CheckpointHistoryDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/checkpoint-history"),
                        ),
                    },
                    {
                        id: "VQ-C099",
                        label: "VQ-C099",
                        library: true,
                        fixtures: [
                            ["一天", "One day"],
                            ["多天", "Many days"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/day-separator").then((module) => ({
                                    default: module.DaySeparatorDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/day-separator"),
                        ),
                    },
                    {
                        id: "VQ-C100",
                        label: "VQ-C100",
                        library: true,
                        fixtures: [
                            ["短对话", "Short thread"],
                            ["多条长消息", "Long messages"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/scroll-anchor").then((module) => ({
                                    default: module.ScrollAnchorDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/scroll-anchor"),
                        ),
                    },
                ],
            },
            {
                id: "library-chat-2",
                icon: "table",
                label: "library-chat-2",
                examples: [
                    {
                        id: "VQ-C101",
                        label: "VQ-C101",
                        library: true,
                        fixtures: [
                            ["已复制", "Copied"],
                            ["有帮助", "Helpful"],
                            ["无帮助", "Unhelpful"],
                            ["重新生成", "Regenerating"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/message-actions").then((module) => ({
                                    default: module.MessageActionsDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/message-actions"),
                        ),
                    },
                    {
                        id: "VQ-C102",
                        label: "VQ-C102",
                        library: true,
                        fixtures: [
                            ["最后分支", "Last branch"],
                            ["单个版本", "Single version"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/message-branches").then((module) => ({
                                    default: module.MessageBranchesDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/message-branches"),
                        ),
                    },
                    {
                        id: "VQ-C103",
                        label: "VQ-C103",
                        library: true,
                        fixtures: [
                            ["空队列", "Nothing queued"],
                            ["不可取消", "No cancel"],
                            ["长队列", "Long queue"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/message-queue").then((module) => ({
                                    default: module.MessageQueueDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/message-queue"),
                        ),
                    },
                    {
                        id: "VQ-C104",
                        label: "VQ-C104",
                        library: true,
                        fixtures: [
                            ["完成", "Complete"],
                            ["生成中", "Streaming"],
                            ["不足一秒", "Sub-second"],
                            ["长时间运行", "Long run"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/message-timing").then((module) => ({
                                    default: module.MessageTimingDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/message-timing"),
                        ),
                    },
                    {
                        id: "VQ-C105",
                        label: "VQ-C105",
                        library: true,
                        fixtures: [
                            ["已发送", "Sent"],
                            ["无回复", "No replies"],
                            ["单条回复", "One reply"],
                            ["长消息", "Long message"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/edit-message").then((module) => ({
                                    default: module.EditMessageDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/edit-message"),
                        ),
                    },
                    {
                        id: "VQ-C106",
                        label: "VQ-C106",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/quote-reply").then((module) => ({
                                default: module.QuoteReplyDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C107",
                        label: "VQ-C107",
                        library: true,
                        fixtures: [
                            ["已关闭", "Closed"],
                            ["只读", "Read only"],
                            ["多个长标签", "Long labels"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/regenerate-menu").then((module) => ({
                                    default: module.RegenerateMenuDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/regenerate-menu"),
                        ),
                    },
                    {
                        id: "VQ-C108",
                        label: "VQ-C108",
                        library: true,
                        fixtures: [
                            ["已填写", "Filled in"],
                            ["已发送", "Sent"],
                            ["只读", "Read only"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/feedback-dialog").then((module) => ({
                                    default: module.FeedbackDialogDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/feedback-dialog"),
                        ),
                    },
                ],
            },
            {
                id: "library-chat-3",
                icon: "code",
                label: "library-chat-3",
                examples: [
                    {
                        id: "VQ-C109",
                        label: "VQ-C109",
                        library: true,
                        fixtures: [
                            ["已筛选", "Filtered"],
                            ["无匹配", "No matches"],
                            ["长名称", "Long names"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/composer-mentions").then((module) => ({
                                    default: module.ComposerMentionsDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/composer-mentions"),
                        ),
                    },
                    {
                        id: "VQ-C110",
                        label: "VQ-C110",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/composer-models").then((module) => ({
                                default: module.ComposerModelsDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C111",
                        label: "VQ-C111",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/composer-slash").then((module) => ({
                                default: module.ComposerSlashDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C112",
                        label: "VQ-C112",
                        library: true,
                        fixtures: [
                            ["录音中", "Recording"],
                            ["转写中", "Transcribing"],
                            ["已转写", "Transcribed"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/composer-voice").then((module) => ({
                                    default: module.ComposerVoiceDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/composer-voice"),
                        ),
                    },
                    {
                        id: "VQ-C113",
                        label: "VQ-C113",
                        library: true,
                        fixtures: [
                            ["键盘展开", "Keyboard open"],
                            ["就绪", "Ready"],
                            ["运行中", "Running"],
                            ["禁用", "Disabled"],
                            ["长输入", "Long input"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/mobile-composer").then((module) => ({
                                    default: module.MobileComposerDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/mobile-composer"),
                        ),
                    },
                    {
                        id: "VQ-C114",
                        label: "VQ-C114",
                        library: true,
                        fixtures: [
                            ["长草稿", "Long draft"],
                            ["多行", "Multi-line"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/draft-restore").then((module) => ({
                                    default: module.DraftRestoreDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/draft-restore"),
                        ),
                    },
                    {
                        id: "VQ-C115",
                        label: "VQ-C115",
                        library: true,
                        fixtures: [
                            ["已筛选", "Filtered"],
                            ["无匹配", "No matches"],
                            ["未选中", "No selection"],
                            ["长提示词", "Long prompt"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/prompt-library").then((module) => ({
                                    default: module.PromptLibraryDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/prompt-library"),
                        ),
                    },
                    {
                        id: "VQ-C116",
                        label: "VQ-C116",
                        library: true,
                        fixtures: [
                            ["已筛选", "Filtered"],
                            ["无匹配", "No matches"],
                            ["长列表", "Long list"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/command-palette").then((module) => ({
                                    default: module.CommandPaletteDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/command-palette"),
                        ),
                    },
                ],
            },
            {
                id: "library-chat-4",
                icon: "execution",
                label: "library-chat-4",
                examples: [
                    {
                        id: "VQ-C117",
                        label: "VQ-C117",
                        library: true,
                        fixtures: [
                            ["带计时", "With timer"],
                            ["长标签", "Long label"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/thinking-indicator").then((module) => ({
                                    default: module.ThinkingIndicatorDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/thinking-indicator"),
                        ),
                    },
                    {
                        id: "VQ-C118",
                        label: "VQ-C118",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/typing-indicator").then((module) => ({
                                default: module.TypingIndicatorDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C119",
                        label: "VQ-C119",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/typing-indicator").then((module) => ({
                                default: module.TypingIndicatorBareDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C120",
                        label: "VQ-C120",
                        library: true,
                        fixtures: [
                            ["生成中", "Streaming"],
                            ["完成", "Complete"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/streaming-text").then((module) => ({
                                    default: module.StreamingTextDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/streaming-text"),
                        ),
                    },
                    {
                        id: "VQ-C121",
                        label: "VQ-C121",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/reasoning-panel").then((module) => ({
                                default: module.ReasoningPanelDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C122",
                        label: "VQ-C122",
                        library: true,
                        fixtures: [
                            ["无输出", "No output"],
                            ["令牌上限", "Token limit"],
                            ["长片段内容", "Long partial"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/stopped-run").then((module) => ({
                                    default: module.StoppedRunDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/stopped-run"),
                        ),
                    },
                    {
                        id: "VQ-C123",
                        label: "VQ-C123",
                        library: true,
                        fixtures: [
                            ["已断开", "Dropped"],
                            ["重新连接", "Reconnecting"],
                            ["已恢复连接", "Resumed"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/connection-state").then((module) => ({
                                    default: module.ConnectionStateDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/connection-state"),
                        ),
                    },
                    {
                        id: "VQ-C124",
                        label: "VQ-C124",
                        library: true,
                        fixtures: [
                            ["两人发言", "Two speakers"],
                            ["长轮次", "Long turns"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/speaker-identity").then((module) => ({
                                    default: module.SpeakerIdentityDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/speaker-identity"),
                        ),
                    },
                ],
            },
            {
                id: "library-chat-5",
                icon: "settings",
                label: "library-chat-5",
                examples: [
                    {
                        id: "VQ-C125",
                        label: "VQ-C125",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/suggestions").then((module) => ({
                                default: module.SuggestionsDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C126",
                        label: "VQ-C126",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/suggestions").then((module) => ({
                                default: module.SuggestionsListDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C127",
                        label: "VQ-C127",
                        library: true,
                        fixtures: [
                            ["不可用", "Unavailable"],
                            ["达到限制", "Limit reached"],
                            ["低于下限", "Below minimum"],
                            ["已回答", "Answered"],
                            ["多份回执", "Multi receipt"],
                            ["尚未选择", "Nothing picked"],
                            ["只读", "Read only"],
                            ["长选项", "Long options"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/option-list").then((module) => ({
                                    default: module.OptionListDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/option-list"),
                        ),
                    },
                    {
                        id: "VQ-C128",
                        label: "VQ-C128",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/option-list").then((module) => ({
                                default: module.OptionListMultipleDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C129",
                        label: "VQ-C129",
                        library: true,
                        fixtures: [
                            ["已预填", "Prefilled"],
                            ["多选", "Multiple pick"],
                            ["已回答", "Answered"],
                            ["部分回答", "Partial answers"],
                            ["只读", "Read only"],
                            ["长问题", "Long question"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/question-flow").then((module) => ({
                                    default: module.QuestionFlowDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/question-flow"),
                        ),
                    },
                    {
                        id: "VQ-C130",
                        label: "VQ-C130",
                        library: true,
                        fixtures: [
                            ["字段缺失", "Missing field"],
                            ["已发送", "Sent"],
                            ["已拒绝", "Declined"],
                            ["长请求", "Long request"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/elicitation-form").then((module) => ({
                                    default: module.ElicitationFormDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/elicitation-form"),
                        ),
                    },
                    {
                        id: "VQ-C131",
                        label: "VQ-C131",
                        library: true,
                        fixtures: [
                            ["连接中", "Connecting"],
                            ["聆听", "Listening"],
                            ["思考", "Thinking"],
                            ["说话", "Speaking"],
                            ["静音", "Muted"],
                            ["无控件", "No controls"],
                            ["长转录", "Long transcript"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/voice-conversation").then((module) => ({
                                    default: module.VoiceConversationDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/voice-conversation"),
                        ),
                    },
                    {
                        id: "VQ-C132",
                        label: "VQ-C132",
                        library: true,
                        fixtures: [
                            ["未开始", "Not started"],
                            ["播放中", "Playing"],
                            ["暂停", "Paused"],
                            ["两倍速", "Double speed"],
                            ["已结束", "Finished"],
                            ["长回答", "Long answer"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/read-aloud").then((module) => ({
                                    default: module.ReadAloudDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/read-aloud"),
                        ),
                    },
                ],
            },
        ],
        chapter: "desktop",
    },
    {
        id: "library-tasks",
        label: "library-tasks",
        icon: "nav-checklist",
        categories: [
            {
                id: "library-tasks-1",
                icon: "nav-checklist",
                label: "library-tasks-1",
                examples: [
                    {
                        id: "VQ-C133",
                        label: "VQ-C133",
                        library: true,
                        fixtures: [
                            ["已连接", "Connected"],
                            ["无技能", "No skills"],
                            ["长详情", "Long details"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/agent-card").then((module) => ({
                                    default: module.AgentCardDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/agent-card"),
                        ),
                    },
                    {
                        id: "VQ-C134",
                        label: "VQ-C134",
                        library: true,
                        fixtures: [
                            ["交接中", "Handing off"],
                            ["已完成交接", "Settled"],
                            ["无传递内容", "Nothing carried"],
                            ["长上下文", "Long context"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/agent-handoff").then((module) => ({
                                    default: module.AgentHandoffDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/agent-handoff"),
                        ),
                    },
                    {
                        id: "VQ-C135",
                        label: "VQ-C135",
                        library: true,
                        fixtures: [
                            ["进行中", "In progress"],
                            ["已完成", "Done"],
                            ["没有数据", "Empty"],
                            ["长步骤", "Long steps"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/agent-plan").then((module) => ({
                                    default: module.AgentPlanDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/agent-plan"),
                        ),
                    },
                    {
                        id: "VQ-C136",
                        label: "VQ-C136",
                        library: true,
                        fixtures: [
                            ["工作中", "Working"],
                            ["等待中", "Waiting"],
                            ["已完成", "Done"],
                            ["失败", "Failed"],
                            ["长标签", "Long label"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/agent-status").then((module) => ({
                                    default: module.AgentStatusDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/agent-status"),
                        ),
                    },
                    {
                        id: "VQ-C137",
                        label: "VQ-C137",
                        library: true,
                        fixtures: [
                            ["启动中", "Starting"],
                            ["部分完成", "Partly done"],
                            ["总结中", "Summarizing"],
                            ["长名称", "Long names"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/subagent-list").then((module) => ({
                                    default: module.SubagentListDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/subagent-list"),
                        ),
                    },
                    {
                        id: "VQ-C138",
                        label: "VQ-C138",
                        library: true,
                        fixtures: [
                            ["工作中", "Working"],
                            ["等待中", "Waiting"],
                            ["已完成", "Done"],
                            ["失败", "Failed"],
                            ["已取消", "Cancelled"],
                            ["长标签", "Long label"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/task-card").then((module) => ({
                                    default: module.TaskCardDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/task-card"),
                        ),
                    },
                    {
                        id: "VQ-C139",
                        label: "VQ-C139",
                        library: true,
                        fixtures: [
                            ["未开始", "Not started"],
                            ["失败项", "Failed item"],
                            ["已完成", "Done"],
                            ["没有数据", "Empty"],
                            ["已收起", "Folded"],
                            ["长条目", "Long items"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/todo-list").then((module) => ({
                                    default: module.TodoListDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/todo-list"),
                        ),
                    },
                    {
                        id: "VQ-C140",
                        label: "VQ-C140",
                        library: true,
                        fixtures: [
                            ["暂停", "Paused"],
                            ["从未运行", "Never run"],
                            ["失败中", "Failing"],
                            ["超长名称", "Long name"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/schedule-card").then((module) => ({
                                    default: module.ScheduleCardDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/schedule-card"),
                        ),
                    },
                ],
            },
            {
                id: "library-tasks-2",
                icon: "table",
                label: "library-tasks-2",
                examples: [
                    {
                        id: "VQ-C141",
                        label: "VQ-C141",
                        library: true,
                        fixtures: [
                            ["运行中", "Running"],
                            ["等待输入", "Needs input"],
                            ["已完成", "Completed"],
                            ["已停止", "Stopped"],
                            ["失败", "Failed"],
                            ["仅回答", "Answer only"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/run-activity").then((module) => ({
                                    default: module.RunActivityDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/run-activity"),
                        ),
                    },
                    {
                        id: "VQ-C142",
                        label: "VQ-C142",
                        library: true,
                        fixtures: [
                            ["启动中", "Starting"],
                            ["运行中", "Running"],
                            ["已完成", "Done"],
                            ["部分完成", "Partial"],
                            ["失败", "Failed"],
                            ["已取消", "Cancelled"],
                            ["不可取消", "No cancel"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/job-progress").then((module) => ({
                                    default: module.JobProgressDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/job-progress"),
                        ),
                    },
                    {
                        id: "VQ-C143",
                        label: "VQ-C143",
                        library: true,
                        fixtures: [
                            ["运行中", "Running"],
                            ["一个失败", "One failed"],
                            ["一次调用", "Single call"],
                            ["多次调用", "Many calls"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/tool-group").then((module) => ({
                                    default: module.ToolGroupDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/tool-group"),
                        ),
                    },
                    {
                        id: "VQ-C144",
                        label: "VQ-C144",
                        library: true,
                        fixtures: [
                            ["生成中", "Streaming"],
                            ["折叠", "Collapsed"],
                            ["无变更", "No changes"],
                            ["长会话", "Long session"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/tool-timeline").then((module) => ({
                                    default: module.ToolTimelineDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/tool-timeline"),
                        ),
                    },
                    {
                        id: "VQ-C145",
                        label: "VQ-C145",
                        library: true,
                        fixtures: [
                            ["重试中", "Retrying"],
                            ["最后一次", "Final attempt"],
                            ["必填", "Required"],
                            ["长错误信息", "Long error"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/tool-error").then((module) => ({
                                    default: module.ToolErrorDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/tool-error"),
                        ),
                    },
                    {
                        id: "VQ-C146",
                        label: "VQ-C146",
                        library: true,
                        fixtures: [
                            ["生成中", "Streaming"],
                            ["已完成", "Completed"],
                            ["失败区间", "Failed span"],
                            ["无区间", "No spans"],
                            ["深层链路", "Deep trace"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/trace-waterfall").then((module) => ({
                                    default: module.TraceWaterfallDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/trace-waterfall"),
                        ),
                    },
                    {
                        id: "VQ-C147",
                        label: "VQ-C147",
                        library: true,
                        fixtures: [
                            ["尚在处理", "In flight"],
                            ["全部就绪", "All ready"],
                            ["失败", "Failed"],
                            ["没有数据", "Empty"],
                            ["只读", "Read only"],
                            ["多个长标题", "Long titles"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/background-inbox").then((module) => ({
                                    default: module.BackgroundInboxDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/background-inbox"),
                        ),
                    },
                    {
                        id: "VQ-C148",
                        label: "VQ-C148",
                        library: true,
                        fixtures: [
                            ["无活动", "No activity"],
                            ["稀疏", "Sparse"],
                            ["四周", "Four weeks"],
                            ["全年", "Full year"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/activity-graph").then((module) => ({
                                    default: module.ActivityGraphDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/activity-graph"),
                        ),
                    },
                ],
            },
            {
                id: "library-tasks-3",
                icon: "code",
                label: "library-tasks-3",
                examples: [
                    {
                        id: "VQ-C149",
                        label: "VQ-C149",
                        library: true,
                        fixtures: [
                            ["运行中", "Running"],
                            ["失败", "Failed"],
                            ["无输出", "No output"],
                            ["折叠", "Collapsed"],
                            ["已截断", "Truncated"],
                            ["长命令", "Long command"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/terminal-block").then((module) => ({
                                    default: module.TerminalBlockDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/terminal-block"),
                        ),
                    },
                    {
                        id: "VQ-C150",
                        label: "VQ-C150",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/terminal-block").then((module) => ({
                                default: module.TerminalBlockInkDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C151",
                        label: "VQ-C151",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/terminal-block").then((module) => ({
                                default: module.TerminalBlockFailedDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C152",
                        label: "VQ-C152",
                        library: true,
                        fixtures: [
                            ["未运行", "Not run"],
                            ["运行中", "Running"],
                            ["报错", "Error"],
                            ["无输出", "No output"],
                            ["只读", "Read only"],
                            ["长输出", "Long output"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/code-runner").then((module) => ({
                                    default: module.CodeRunnerDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/code-runner"),
                        ),
                    },
                    {
                        id: "VQ-C153",
                        label: "VQ-C153",
                        library: true,
                        fixtures: [
                            ["空闲", "Idle"],
                            ["第一步", "First step"],
                            ["最后一步", "Last step"],
                            ["长目标", "Long target"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/computer-use").then((module) => ({
                                    default: module.ComputerUseDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/computer-use"),
                        ),
                    },
                    {
                        id: "VQ-C154",
                        label: "VQ-C154",
                        library: true,
                        fixtures: [
                            ["生成中", "Streaming"],
                            ["无变更", "No changes"],
                            ["仅删除", "Deletions only"],
                            ["深层目录", "Deep tree"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/file-tree").then((module) => ({
                                    default: module.FileTreeDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/file-tree"),
                        ),
                    },
                    {
                        id: "VQ-C155",
                        label: "VQ-C155",
                        library: true,
                        fixtures: [
                            ["写入中", "Writing"],
                            ["刚开始", "Just started"],
                            ["已写入", "Written"],
                            ["长标题", "Long title"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/artifact-card").then((module) => ({
                                    default: module.ArtifactCardDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/artifact-card"),
                        ),
                    },
                    {
                        id: "VQ-C156",
                        label: "VQ-C156",
                        library: true,
                        fixtures: [
                            ["审阅中", "In review"],
                            ["就绪", "Ready"],
                            ["全部舍弃", "All discarded"],
                            ["只读", "Read only"],
                            ["长行", "Long lines"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/reviewable-diff").then((module) => ({
                                    default: module.ReviewableDiffDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/reviewable-diff"),
                        ),
                    },
                ],
            },
            {
                id: "library-tasks-4",
                icon: "execution",
                label: "library-tasks-4",
                examples: [
                    {
                        id: "VQ-C157",
                        label: "VQ-C157",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/model-picker").then((module) => ({
                                default: module.ModelPickerDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C158",
                        label: "VQ-C158",
                        library: true,
                        fixtures: [
                            ["未开始", "Not started"],
                            ["预算耗尽", "Budget spent"],
                            ["只读", "Read only"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/reasoning-effort").then((module) => ({
                                    default: module.ReasoningEffortDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/reasoning-effort"),
                        ),
                    },
                    {
                        id: "VQ-C159",
                        label: "VQ-C159",
                        library: true,
                        fixtures: [
                            ["需要授权", "Needs auth"],
                            ["连接中", "Connecting"],
                            ["失败", "Failed"],
                            ["没有服务", "No servers"],
                            ["多个工具", "Many tools"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/mcp-server-panel").then((module) => ({
                                    default: module.McpServerPanelDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/mcp-server-panel"),
                        ),
                    },
                    {
                        id: "VQ-C160",
                        label: "VQ-C160",
                        library: true,
                        fixtures: [
                            ["仅限本次", "This session"],
                            ["始终允许", "Always"],
                            ["已驳回", "Denied"],
                            ["只读", "Read only"],
                            ["范围较广", "Wide reach"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/permission-grant").then((module) => ({
                                    default: module.PermissionGrantDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/permission-grant"),
                        ),
                    },
                    {
                        id: "VQ-C161",
                        label: "VQ-C161",
                        library: true,
                        fixtures: [
                            ["无替代项", "No alternative"],
                            ["长提示", "Long notice"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/guardrail-notice").then((module) => ({
                                    default: module.GuardrailNoticeDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/guardrail-notice"),
                        ),
                    },
                    {
                        id: "VQ-C162",
                        label: "VQ-C162",
                        library: true,
                        fixtures: [
                            ["只读", "Read only"],
                            ["空提示词", "Blank prompt"],
                            ["限制范围", "Clamped"],
                            ["长提示词", "Long prompt"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/settings-panel").then((module) => ({
                                    default: module.SettingsPanelDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/settings-panel"),
                        ),
                    },
                    {
                        id: "VQ-C163",
                        label: "VQ-C163",
                        library: true,
                        fixtures: [
                            ["中间步骤", "Middle step"],
                            ["最后一步", "Last step"],
                            ["单步", "Single step"],
                            ["长步骤内容", "Long step"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/onboarding").then((module) => ({
                                    default: module.OnboardingDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/onboarding"),
                        ),
                    },
                    {
                        id: "VQ-C164",
                        label: "VQ-C164",
                        library: true,
                        fixtures: [
                            ["已关闭", "Closed"],
                            ["未读", "Unread"],
                            ["已展开", "Open"],
                            ["无提示词", "No prompts"],
                            ["只读", "Read only"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/launcher-bubble").then((module) => ({
                                    default: module.LauncherBubbleDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/launcher-bubble"),
                        ),
                    },
                ],
            },
            {
                id: "library-tasks-5",
                icon: "settings",
                label: "library-tasks-5",
                examples: [
                    {
                        id: "VQ-C165",
                        label: "VQ-C165",
                        library: true,
                        fixtures: [
                            ["新对话", "Fresh thread"],
                            ["接近上限", "Near limit"],
                            ["超过上限", "Over limit"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/context-breakdown").then((module) => ({
                                    default: module.ContextBreakdownDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/context-breakdown"),
                        ),
                    },
                    {
                        id: "VQ-C166",
                        label: "VQ-C166",
                        library: true,
                        fixtures: [
                            ["余量充足", "Plenty left"],
                            ["即将用尽", "Nearly out"],
                            ["已耗尽", "Exhausted"],
                            ["限额为零", "Zero limit"],
                            ["超过上限", "Over limit"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/quota-banner").then((module) => ({
                                    default: module.QuotaBannerDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/quota-banner"),
                        ),
                    },
                    {
                        id: "VQ-C167",
                        label: "VQ-C167",
                        library: true,
                        fixtures: [
                            ["单模型", "One model"],
                            ["无花费", "No spend"],
                            ["小占比", "Tiny share"],
                            ["多模型", "Many models"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/cost-meter").then((module) => ({
                                    default: module.CostMeterDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/cost-meter"),
                        ),
                    },
                    {
                        id: "VQ-C168",
                        label: "VQ-C168",
                        library: true,
                        fixtures: [
                            ["无更新", "Nothing new"],
                            ["已更新", "Updated"],
                            ["只读", "Read only"],
                            ["没有数据", "Empty"],
                            ["多条记忆", "Many memories"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/memory-chips").then((module) => ({
                                    default: module.MemoryChipsDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/memory-chips"),
                        ),
                    },
                    {
                        id: "VQ-C169",
                        label: "VQ-C169",
                        library: true,
                        fixtures: [
                            ["零值", "Zero"],
                            ["大数值", "Large value"],
                            ["负数", "Negative"],
                            ["小数", "Decimal"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/number-ticker").then((module) => ({
                                    default: module.NumberTickerDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/number-ticker"),
                        ),
                    },
                ],
            },
        ],
        chapter: "desktop",
    },
    {
        id: "library-content",
        label: "library-content",
        icon: "nav-document",
        categories: [
            {
                id: "library-content-1",
                icon: "nav-document",
                label: "library-content-1",
                examples: [
                    {
                        id: "VQ-C170",
                        label: "VQ-C170",
                        library: true,
                        fixtures: [
                            ["搜索中", "Searching"],
                            ["部分完成", "Partial"],
                            ["已完成", "Done"],
                            ["无结果", "No results"],
                            ["多个长标题", "Long titles"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/web-search").then((module) => ({
                                    default: module.WebSearchDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/web-search"),
                        ),
                    },
                    {
                        id: "VQ-C171",
                        label: "VQ-C171",
                        library: true,
                        fixtures: [
                            ["无标题", "No title"],
                            ["文档", "Documents"],
                            ["不安全网址", "Unsafe URL"],
                            ["无网站图标", "No favicon"],
                            ["多个长标题", "Long titles"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/sources").then((module) => ({
                                    default: module.SourcesDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/sources"),
                        ),
                    },
                    {
                        id: "VQ-C172",
                        label: "VQ-C172",
                        library: true,
                        fixtures: [
                            ["已展开", "Open"],
                            ["无元信息", "No metadata"],
                            ["多个来源", "Many sources"],
                            ["长片段", "Long snippet"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/inline-citation").then((module) => ({
                                    default: module.InlineCitationDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/inline-citation"),
                        ),
                    },
                    {
                        id: "VQ-C173",
                        label: "VQ-C173",
                        library: true,
                        fixtures: [
                            ["单段", "One passage"],
                            ["只读", "Read only"],
                            ["同页", "Same page"],
                            ["长引文", "Long quote"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/document-reference").then((module) => ({
                                    default: module.DocumentReferenceDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/document-reference"),
                        ),
                    },
                    {
                        id: "VQ-C174",
                        label: "VQ-C174",
                        library: true,
                        fixtures: [
                            ["检索中", "Retrieving"],
                            ["部分完成", "Partial"],
                            ["无段落", "No passages"],
                            ["低分", "Low scores"],
                            ["长段落", "Long passages"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/retrieval-chunks").then((module) => ({
                                    default: module.RetrievalChunksDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/retrieval-chunks"),
                        ),
                    },
                    {
                        id: "VQ-C175",
                        label: "VQ-C175",
                        library: true,
                        fixtures: [
                            ["无图片", "No image"],
                            ["仅网址", "URL only"],
                            ["长文本", "Long text"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/link-preview").then((module) => ({
                                    default: module.LinkPreviewDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/link-preview"),
                        ),
                    },
                    {
                        id: "VQ-C176",
                        label: "VQ-C176",
                        library: true,
                        Demo: agentElement(() =>
                            import("../../../vendor/catalog/demo/elements/link-preview").then((module) => ({
                                default: module.LinkPreviewCompactDemo,
                            })),
                        ),
                    },
                    {
                        id: "VQ-C177",
                        label: "VQ-C177",
                        library: true,
                        fixtures: [
                            ["有来源", "Sourced claim"],
                            ["推断", "Inferred claim"],
                            ["猜测", "Guess"],
                            ["全部有来源", "All sourced"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/confidence-marker").then((module) => ({
                                    default: module.ConfidenceMarkerDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/confidence-marker"),
                        ),
                    },
                ],
            },
            {
                id: "library-content-2",
                icon: "table",
                label: "library-content-2",
                examples: [
                    {
                        id: "VQ-C178",
                        label: "VQ-C178",
                        library: true,
                        fixtures: [
                            ["没有数据", "Empty"],
                            ["大纲", "Outline"],
                            ["部分完成", "Partial"],
                            ["已完成", "Done"],
                            ["长章节", "Long sections"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/research-report").then((module) => ({
                                    default: module.ResearchReportDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/research-report"),
                        ),
                    },
                    {
                        id: "VQ-C179",
                        label: "VQ-C179",
                        library: true,
                        fixtures: [
                            ["未选择", "No pick"],
                            ["三个选项", "Three options"],
                            ["大部分缺失", "Mostly missing"],
                            ["长文本", "Long text"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/comparison-card").then((module) => ({
                                    default: module.ComparisonCardDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/comparison-card"),
                        ),
                    },
                    {
                        id: "VQ-C180",
                        label: "VQ-C180",
                        library: true,
                        fixtures: [
                            ["待处理", "Pending"],
                            ["已接受", "Accepted"],
                            ["长理由", "Long rationale"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/recommendation-card").then((module) => ({
                                    default: module.RecommendationCardDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/recommendation-card"),
                        ),
                    },
                    {
                        id: "VQ-C181",
                        label: "VQ-C181",
                        library: true,
                        fixtures: [
                            ["生成中", "Streaming"],
                            ["混合", "Mixed"],
                            ["失败中", "Failing"],
                            ["长标准", "Long criteria"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/score-breakdown").then((module) => ({
                                    default: module.ScoreBreakdownDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/score-breakdown"),
                        ),
                    },
                    {
                        id: "VQ-C182",
                        label: "VQ-C182",
                        library: true,
                        fixtures: [
                            ["无记录", "No rows"],
                            ["生成中", "Streaming"],
                            ["无副标题", "No subtitle"],
                            ["长值", "Long values"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/spec-sheet").then((module) => ({
                                    default: module.SpecSheetDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/spec-sheet"),
                        ),
                    },
                    {
                        id: "VQ-C183",
                        label: "VQ-C183",
                        library: true,
                        fixtures: [
                            ["生成中", "Streaming"],
                            ["全部过去", "All past"],
                            ["全部待办", "All upcoming"],
                            ["单个事件", "Single event"],
                            ["详细说明", "Long detail"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/timeline").then((module) => ({
                                    default: module.TimelineDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/timeline"),
                        ),
                    },
                    {
                        id: "VQ-C184",
                        label: "VQ-C184",
                        library: true,
                        fixtures: [
                            ["生成中", "Streaming"],
                            ["完成", "Complete"],
                            ["无标签", "No label"],
                            ["长表达式", "Long expression"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/math-block").then((module) => ({
                                    default: module.MathBlockDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/math-block"),
                        ),
                    },
                ],
            },
            {
                id: "library-content-3",
                icon: "code",
                label: "library-content-3",
                examples: [
                    {
                        id: "VQ-C185",
                        label: "VQ-C185",
                        library: true,
                        fixtures: [
                            ["空画布", "Empty canvas"],
                            ["写入中", "Writing"],
                            ["已保存", "Saved"],
                            ["无操作", "No actions"],
                            ["长文档", "Long document"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/canvas-split").then((module) => ({
                                    default: module.CanvasSplitDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/canvas-split"),
                        ),
                    },
                    {
                        id: "VQ-C186",
                        label: "VQ-C186",
                        library: true,
                        fixtures: [
                            ["已放大", "Zoomed in"],
                            ["已缩小", "Zoomed out"],
                            ["无全屏", "No fullscreen"],
                            ["长标题", "Long title"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/diagram").then((module) => ({
                                    default: module.DiagramDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/diagram"),
                        ),
                    },
                    {
                        id: "VQ-C187",
                        label: "VQ-C187",
                        library: true,
                        fixtures: [
                            ["生成中", "Streaming"],
                            ["未开始", "Not started"],
                            ["运行中", "Running"],
                            ["已完成", "Done"],
                            ["宽图", "Wide graph"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/flow-graph").then((module) => ({
                                    default: module.FlowGraphDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/flow-graph"),
                        ),
                    },
                    {
                        id: "VQ-C188",
                        label: "VQ-C188",
                        library: true,
                        fixtures: [
                            ["单个地点", "One place"],
                            ["无路线", "No route"],
                            ["无地点", "No places"],
                            ["只读", "Read only"],
                            ["多个站点", "Many stops"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/map-answer").then((module) => ({
                                    default: module.MapAnswerDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/map-answer"),
                        ),
                    },
                    {
                        id: "VQ-C194",
                        label: "VQ-C194",
                        library: true,
                        fixtures: [
                            ["单个地点", "One place"],
                            ["无地点", "No places"],
                            ["坐标错误", "Bad coordinates"],
                            ["长路线", "Long route"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/geo-map").then((module) => ({
                                    default: module.GeoMapDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/geo-map"),
                        ),
                    },
                    {
                        id: "VQ-C189",
                        label: "VQ-C189",
                        library: true,
                        fixtures: [
                            ["加载中", "Loading"],
                            ["已加载", "Loaded"],
                            ["沙箱页面", "Sandboxed frame"],
                            ["长网址", "Long URL"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/web-preview").then((module) => ({
                                    default: module.WebPreviewDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/web-preview"),
                        ),
                    },
                ],
            },
            {
                id: "library-content-4",
                icon: "execution",
                label: "library-content-4",
                examples: [
                    {
                        id: "VQ-C190",
                        label: "VQ-C190",
                        library: true,
                        fixtures: [
                            ["生成图片", "Generating"],
                            ["已完成", "Done"],
                            ["不可重新生成", "No regenerate"],
                            ["长提示词", "Long prompt"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/image-generation").then((module) => ({
                                    default: module.ImageGenerationDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/image-generation"),
                        ),
                    },
                    {
                        id: "VQ-C191",
                        label: "VQ-C191",
                        library: true,
                        fixtures: [
                            ["单图", "Single image"],
                            ["满格", "Full grid"],
                            ["图片失效", "Broken image"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/image-gallery").then((module) => ({
                                    default: module.ImageGalleryDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/image-gallery"),
                        ),
                    },
                    {
                        id: "VQ-C192",
                        label: "VQ-C192",
                        library: true,
                        fixtures: [
                            ["不能播放", "Can't play"],
                            ["长标题", "Long title"],
                            ["竖屏视频", "Portrait video"],
                            ["无标题", "No title"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/media-player").then((module) => ({
                                    default: module.AudioPlayerDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/media-player"),
                        ),
                    },
                    {
                        id: "VQ-C193",
                        label: "VQ-C193",
                        library: true,
                        fixtures: [
                            ["不能播放", "Can't play"],
                            ["长标题", "Long title"],
                            ["竖屏视频", "Portrait video"],
                            ["无标题", "No title"],
                        ],
                        Demo: agentElement(
                            () =>
                                import("../../../vendor/catalog/demo/elements/media-player").then((module) => ({
                                    default: module.VideoPlayerDemo,
                                })),
                            () => import("../../../vendor/catalog/demo/elements/states/media-player"),
                        ),
                    },
                ],
            },
        ],
        chapter: "desktop",
    },
];
