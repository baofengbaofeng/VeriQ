import { PreviewButton } from "../../components/attachments/PreviewButton";
import { FileInput } from "../../components/Input";
import { useState, lazy, Suspense, type ComponentType } from "react";
import {
    AvatarExample,
    ButtonExample,
    IconButtonExample,
    SelectExample,
    SourceDiffExample,
    SourceEditorExample,
    StatusExample,
    TooltipExample,
} from "./ControlExamples";
import { ActionExample, ConfirmationExample, DrawerExample, FeedbackExample, FormExample } from "./OverlayExamples";
import { DetailsTableExample, ExampleCombobox, SearchableTableExample, SimpleTableExample } from "./TableExamples";
import { AnalyticsExample } from "./AnalyticsExample";
import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { tx } from "../../i18n/locale";
import {
    CheckboxExample,
    CopyFieldExample,
    DesktopDiagnosticsExample,
    DesktopLanguageExample,
    DesktopLoginExample,
    DesktopNavigationExample,
    DesktopOriginExample,
    InputExample,
    NumberExample,
    RadioExample,
    SwitchExample,
    TagExample,
    TextareaExample,
    UuidExample,
} from "./AdditionalExamples";
import type { definitions } from "./definitions";
import { SidebarExample, MenuExample, BreadcrumbExample, TabsExample } from "./NavigationExamples";
import {
    PaginationExample,
    SearchExample,
    FieldExample,
    FailureExample,
    NoticeExample,
    FileExample,
    FilterExample,
} from "./StateExamples";
import { libraryGroups } from "./library-catalog";
import type { PreviewState } from "./preview-state";
import type { PreviewCopy } from "./copy";

export type PreviewExample = {
    id: keyof typeof definitions;
    label: PreviewCopy;
    library?: boolean;
    fixtures?: readonly (readonly [string, string])[];
    states?: readonly Exclude<PreviewState, "normal" | `sample-${number}`>[];
    Demo: ComponentType<{ active: boolean; source: string; setSource: (source: string) => void }>;
};

type PreviewEntry = { id: string; label: PreviewCopy };
type PreviewLeaf = PreviewEntry & { examples: readonly PreviewExample[] };
type PreviewCategory = { icon: string } & (PreviewLeaf | (PreviewEntry & { children: readonly PreviewLeaf[] }));
export type PreviewGroup = {
    chapter?: "desktop";
    id: string;
    label: PreviewCopy;
    icon: string;
    categories: readonly PreviewCategory[];
};

const AgentExample = lazy(() => import("./AgentExamples"));
function agentDemo(part: import("./AgentExamples").AgentPart, desktop = false) {
    return () => {
        return (
            <Suspense fallback={<Spinner label={tx("Loading page")} />}>
                <AgentExample part={part} desktop={desktop} />
            </Suspense>
        );
    };
}

const dialogCategory: PreviewCategory = {
    id: "dialogs",
    label: "dialogs",
    icon: "preview-dialog",
    examples: [
        { id: "VQ-C001", label: "feedback", Demo: FeedbackExample },
        { id: "VQ-C039", label: "successButton", Demo: (props) => <FeedbackExample {...props} result="success" /> },
        { id: "VQ-C040", label: "failureButton", Demo: (props) => <FeedbackExample {...props} result="failure" /> },
        { id: "VQ-C002", label: "action", Demo: ActionExample },
        { id: "VQ-C201", label: "attachmentPreview", Demo: AttachmentExample },
        { id: "VQ-C003", label: "form", Demo: FormExample },
    ],
};

const overlays: PreviewGroup = {
    id: "overlays",
    label: "overlayGroup",
    icon: "preview-dialog",
    categories: [
        dialogCategory,
        {
            id: "confirmation",
            label: "confirmation",
            icon: "preview-confirmation",
            examples: [{ id: "VQ-C004", label: "confirmation", Demo: ConfirmationExample }],
        },
        {
            id: "drawers",
            label: "drawers",
            icon: "preview-drawer",
            examples: [{ id: "VQ-C005", label: "drawerTitle", Demo: DrawerExample }],
        },
    ],
};

/**
 * Component numbers are permanent references. Keep each number when moving, relabeling, or translating its example.
 */
const previewGroups: readonly PreviewGroup[] = [
    overlays,
    {
        id: "table-controls",
        label: "tableGroup",
        icon: "preview-table",
        categories: [
            {
                id: "tables",
                label: "tables",
                icon: "preview-table",
                children: [
                    {
                        id: "simple-table",
                        label: "simpleTable",
                        examples: [
                            { id: "VQ-C006", states: ["error"], label: "simpleTable", Demo: SimpleTableExample },
                        ],
                    },
                    {
                        id: "details-table",
                        label: "detailTable",
                        examples: [
                            {
                                id: "VQ-C007",
                                states: ["loading", "empty", "error"],
                                label: "detailTable",
                                Demo: DetailsTableExample,
                            },
                        ],
                    },
                    {
                        id: "searchable-table",
                        label: "dataTable",
                        examples: [
                            {
                                id: "VQ-C008",
                                states: ["loading", "empty", "error"],
                                label: "dataTable",
                                Demo: SearchableTableExample,
                            },
                        ],
                    },
                ],
            },
            {
                id: "filters",
                label: "filterMenu",
                icon: "table",
                examples: [{ id: "VQ-C055", states: ["empty"], label: "filterMenu", Demo: FilterExample }],
            },
            {
                id: "table-search",
                label: "tableSearch",
                icon: "nav-audit",
                examples: [{ id: "VQ-C197", label: "tableSearch", states: ["empty"], Demo: SearchExample }],
            },
            {
                id: "pagination",
                label: "pagination",
                icon: "nav-catalog",
                examples: [
                    {
                        id: "VQ-C198",
                        label: "pagination",
                        states: ["busy", "single"],
                        Demo: () => <PaginationExample />,
                    },
                    {
                        id: "VQ-C199",
                        label: "plainPagination",
                        states: ["busy", "single"],
                        Demo: () => <PaginationExample transparent />,
                    },
                ],
            },
        ],
    },
    {
        id: "navigation",
        label: "navigationGroup",
        icon: "menu",
        categories: [
            {
                id: "breadcrumb",
                label: "breadcrumb",
                icon: "home",
                examples: [{ id: "VQ-C047", states: ["single"], label: "breadcrumb", Demo: BreadcrumbExample }],
            },

            {
                id: "sidebar-group",
                label: "sidebarGroup",
                icon: "menu",
                examples: [{ id: "VQ-C195", label: "sidebarGroup", Demo: SidebarExample }],
            },
            {
                id: "dropdown",
                label: "dropdown",
                icon: "preview-form",
                examples: [{ id: "VQ-C196", label: "dropdown", states: ["disabled"], Demo: MenuExample }],
            },
            {
                id: "tab-controls",
                label: "tabControls",
                icon: "preview-tabs",
                examples: [
                    { id: "VQ-C014", label: "lineTabs", Demo: () => <TabsExample /> },
                    { id: "VQ-C038", label: "defaultTabs", Demo: () => <TabsExample variant="default" /> },
                    { id: "VQ-C048", label: "iconTabs", Demo: () => <TabsExample variant="icons" /> },
                    { id: "VQ-C049", label: "gridTabs", Demo: () => <TabsExample variant="grid" /> },
                    { id: "VQ-C050", label: "actionTabs", Demo: () => <TabsExample variant="actions" /> },
                    { id: "VQ-C051", label: "scrollTabs", Demo: () => <TabsExample variant="scroll" /> },
                ],
            },
        ],
    },
    {
        id: "charts",
        label: "dataGroup",
        icon: "nav-dashboard",
        categories: [
            {
                id: "accessories",
                label: "accessories",
                icon: "account",
                examples: [
                    { id: "VQ-C015", states: ["empty"], label: "avatar", Demo: AvatarExample },
                    { id: "VQ-C016", label: "help", Demo: TooltipExample },
                    { id: "VQ-C037", label: "uuid", Demo: UuidExample },
                ],
            },
            {
                id: "analytics",
                label: "analyticsChart",
                icon: "execution",
                examples: [
                    {
                        id: "VQ-C019",
                        states: ["loading", "empty", "error"],
                        label: "analyticsChart",
                        Demo: AnalyticsExample,
                    },
                ],
            },
        ],
    },
    {
        id: "statuses",
        label: "feedbackGroup",
        icon: "preview-tag",
        categories: [
            {
                id: "status-labels",
                label: "status-labels",
                icon: "preview-tag",
                examples: [
                    { id: "VQ-C009", label: "statusSuccess", Demo: StatusExample },
                    { id: "VQ-C026", label: "statusNeutral", Demo: () => <TagExample tone="neutral" /> },
                    { id: "VQ-C027", label: "statusAccent", Demo: () => <TagExample tone="accent" /> },
                    { id: "VQ-C028", label: "statusWarning", Demo: () => <TagExample tone="warning" /> },
                    { id: "VQ-C029", label: "statusDanger", Demo: () => <TagExample tone="danger" /> },
                ],
            },
            {
                id: "load-errors",
                label: "errorState",
                icon: "preview-confirmation",
                examples: [{ id: "VQ-C052", label: "errorState", Demo: FailureExample }],
            },
            {
                id: "notice",
                label: "notice",
                icon: "preview-dialog",
                examples: [{ id: "VQ-C053", states: ["error"], label: "notice", Demo: NoticeExample }],
            },
            {
                id: "page-loading",
                label: "pageLoading",
                icon: "preview-tag",
                examples: [
                    { id: "VQ-C020", label: "pageLoading", Demo: () => <PageLoading /> },
                    {
                        id: "VQ-C021",
                        label: "spinner",
                        Demo: () => <Spinner label={tx("Operation in progress")} />,
                    },
                ],
            },
        ],
    },
    {
        id: "actions",
        label: "actionGroup",
        icon: "preview-button",
        categories: [
            {
                id: "buttons",
                label: "buttons",
                icon: "preview-button",
                examples: [
                    {
                        id: "VQ-C022",
                        states: ["busy", "disabled"],
                        label: "primary",
                        Demo: () => <ButtonExample tone="primary" />,
                    },
                    {
                        id: "VQ-C023",
                        states: ["busy", "disabled"],
                        label: "secondary",
                        Demo: () => <ButtonExample tone="secondary" />,
                    },
                    {
                        id: "VQ-C024",
                        states: ["busy", "disabled"],
                        label: "danger",
                        Demo: () => <ButtonExample tone="danger" />,
                    },
                    {
                        id: "VQ-C010",
                        states: ["busy", "disabled"],
                        label: "ghost",
                        Demo: () => <ButtonExample tone="ghost" />,
                    },
                    { id: "VQ-C025", label: "disabled", Demo: () => <ButtonExample tone="disabled" /> },
                ],
            },
            {
                id: "icon-button",
                label: "icon",
                icon: "preview-icon-button",
                examples: [{ id: "VQ-C011", states: ["disabled"], label: "icon", Demo: IconButtonExample }],
            },
        ],
    },
    {
        id: "form-controls",
        label: "controls",
        icon: "preview-form",
        categories: [
            {
                id: "controls",
                label: "selectionControls",
                icon: "preview-form",
                examples: [
                    { id: "VQ-C012", states: ["empty", "disabled"], label: "selectControl", Demo: SelectExample },
                    {
                        id: "VQ-C013",
                        states: ["loading", "empty", "error", "disabled"],
                        label: "combobox",
                        Demo: ExampleCombobox,
                    },
                ],
            },
            {
                id: "text-fields",
                label: "textFields",
                icon: "edit",
                examples: [
                    { id: "VQ-C030", states: ["invalid", "readOnly", "disabled"], label: "input", Demo: InputExample },
                    {
                        id: "VQ-C031",
                        states: ["invalid", "readOnly", "disabled"],
                        label: "textarea",
                        Demo: TextareaExample,
                    },
                    {
                        id: "VQ-C032",
                        states: ["invalid", "readOnly", "disabled"],
                        label: "number",
                        Demo: NumberExample,
                    },
                    { id: "VQ-C036", label: "copyField", Demo: CopyFieldExample },
                    { id: "VQ-C054", states: ["invalid", "disabled"], label: "fileInput", Demo: FileExample },
                    { id: "VQ-C200", label: "formField", states: ["invalid", "disabled"], Demo: FieldExample },
                ],
            },
            {
                id: "choices",
                label: "checkControls",
                icon: "check",
                examples: [
                    { id: "VQ-C033", states: ["disabled"], label: "checkboxInputs", Demo: CheckboxExample },
                    { id: "VQ-C034", states: ["disabled"], label: "radioButtons", Demo: RadioExample },
                    { id: "VQ-C035", states: ["disabled"], label: "switch", Demo: SwitchExample },
                ],
            },
        ],
    },
    {
        id: "agent",
        label: "aiWindow",
        icon: "agent-assistant",
        categories: [
            {
                id: "ai-window",
                label: "aiMessages",
                icon: "agent-assistant",
                examples: [
                    {
                        id: "VQ-C056",
                        label: "aiThread",
                        states: ["loading", "empty", "busy", "error"],
                        Demo: agentDemo("thread"),
                    },
                    { id: "VQ-C057", label: "aiUser", Demo: agentDemo("user") },
                    { id: "VQ-C058", label: "aiReply", states: ["loading", "busy", "error"], Demo: agentDemo("reply") },
                ],
            },
            {
                id: "ai-input",
                label: "aiControls",
                icon: "edit",
                examples: [
                    { id: "VQ-C059", label: "aiComposer", states: ["busy", "error"], Demo: agentDemo("composer") },
                    { id: "VQ-C060", label: "aiPicker", states: ["invalid", "disabled"], Demo: agentDemo("picker") },
                    { id: "VQ-C061", label: "aiFiles", states: ["empty", "disabled"], Demo: agentDemo("files") },
                    { id: "VQ-C062", label: "aiMode", states: ["disabled"], Demo: agentDemo("mode") },
                    { id: "VQ-C063", label: "aiSend", states: ["disabled"], Demo: agentDemo("send") },
                ],
            },
            {
                id: "ai-tasks",
                label: "aiTasks",
                icon: "execution",
                examples: [
                    { id: "VQ-C064", label: "aiContext", Demo: agentDemo("context") },
                    { id: "VQ-C065", label: "aiSteps", states: ["loading", "error"], Demo: agentDemo("steps") },
                    { id: "VQ-C066", label: "aiProposal", states: ["disabled"], Demo: agentDemo("proposal") },
                    { id: "VQ-C067", label: "aiReceipt", Demo: agentDemo("receipt") },
                ],
            },
        ],
    },
    {
        id: "source",
        label: "codeGroup",
        icon: "preview-source",
        categories: [
            {
                id: "source-editor",
                label: "source-editor",
                icon: "preview-source",
                examples: [{ id: "VQ-C017", states: ["readOnly"], label: "source-editor", Demo: SourceEditorExample }],
            },
            {
                id: "source-diff",
                label: "compareSource",
                icon: "code-check",
                examples: [{ id: "VQ-C018", states: ["changed"], label: "compareSource", Demo: SourceDiffExample }],
            },
        ],
    },
    {
        id: "desktop",
        label: "desktopGroup",
        icon: "settings",
        chapter: "desktop",
        categories: [
            {
                id: "desktop-entry",
                label: "desktopEntry",
                icon: "log-in",
                examples: [
                    {
                        id: "VQ-C041",
                        states: ["loading", "busy", "error"],
                        label: "desktopLogin",
                        Demo: DesktopLoginExample,
                    },
                    { id: "VQ-C042", label: "desktopLanguage", Demo: DesktopLanguageExample },
                ],
            },
            {
                id: "desktop-settings",
                label: "desktopSettings",
                icon: "settings",
                examples: [
                    { id: "VQ-C043", states: ["busy"], label: "desktopSections", Demo: DesktopNavigationExample },
                    {
                        id: "VQ-C044",
                        states: ["invalid"],
                        label: "desktopOrigin",
                        Demo: () => <DesktopOriginExample local={false} />,
                    },
                    {
                        id: "VQ-C045",
                        states: ["empty"],
                        label: "desktopOrigins",
                        Demo: () => <DesktopOriginExample local />,
                    },
                    {
                        id: "VQ-C046",
                        states: ["loading", "empty", "error"],
                        label: "diagnostics",
                        Demo: DesktopDiagnosticsExample,
                    },
                ],
            },
        ],
    },
    {
        id: "desktop-agent",
        label: "aiWindow",
        icon: "robot",
        chapter: "desktop",
        categories: [
            {
                id: "desktop-ai",
                label: "aiThread",
                icon: "robot",
                examples: [
                    {
                        id: "VQ-C068",
                        label: "aiThread",
                        states: ["loading", "empty", "busy", "error"],
                        Demo: agentDemo("thread", true),
                    },
                ],
            },
            {
                id: "desktop-ai-input",
                label: "aiControls",
                icon: "preview-form",
                examples: [
                    {
                        id: "VQ-C069",
                        label: "aiComposer",
                        states: ["busy", "error"],
                        Demo: agentDemo("composer", true),
                    },
                    {
                        id: "VQ-C070",
                        label: "aiPicker",
                        states: ["invalid", "disabled"],
                        Demo: agentDemo("picker", true),
                    },
                    { id: "VQ-C071", label: "aiSend", states: ["disabled"], Demo: agentDemo("send", true) },
                ],
            },
        ],
    },
    ...libraryGroups,
];

export const previewChapters = (["web", "desktop"] as const).map((chapter) => ({
    chapter,
    groups: previewGroups.filter((group) => (group.chapter ?? "web") === chapter),
}));

const locations = previewGroups.flatMap((group) =>
    group.categories.flatMap((category) =>
        ("children" in category ? category.children : [category]).flatMap((leaf) =>
            leaf.examples.map((example) => ({
                group,
                category,
                leaf,
                example,
            })),
        ),
    ),
);

export function getPreviewSelection(hash: string) {
    const fragment = hash.slice(1);
    return (
        locations.find(({ group, category, leaf, example }) =>
            [group.id, category.id, leaf.id, example.id].includes(fragment),
        ) ?? locations[0]
    );
}

function AttachmentExample() {
    const [file, setFile] = useState(() => new File(["# VeriQ\n\n**Markdown**"], "VeriQ.md"));
    return (
        <div className="vq-preview-controls">
            <FileInput
                aria-label={tx("Local file")}
                onChange={(e) => {
                    const next = e.currentTarget.files?.[0];
                    if (next) setFile(next);
                }}
            />
            <PreviewButton name={file.name} file={file} />
        </div>
    );
}
